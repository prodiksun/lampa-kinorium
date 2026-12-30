using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Shared;
using Shared.Attributes;
using Shared.Services;
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;

namespace Kinorium;

/// <summary>
/// REST-прокси /kinorium/* (contracts.md §1): health, search, movie/{id}, history,
/// lists/{list} (v2.29 — списки Кинориума: future/done/favorites/favorites_serial),
/// POST status, POST status/delete/{id}, POST favorite (FR-26/FR-27 — «Любимые фильмы»/
/// «Любимые сериалы»), POST login (вход по email/паролю).
///
/// STATELESS (мультипользовательский режим, 25.12.2026): cookie-авторизация каждого
/// устройства приходит в заголовке X-Kinorium-Auth каждого запроса и пробрасывается
/// в upstream; на сервере ничего не хранится (auth.json не читается/не пишется).
/// Без заголовка data-эндпоинты → 401 auth_required (тихая деградация клиента).
/// Кэши изолированы по fp8 = SHA256(cookie)[0:8] запроса (contracts §1.4).
///
/// - ответы всегда application/json; charset=utf-8; успех {"ok":true,…},
///   ошибка {"ok":false,"error":{code,message,details}} (contracts §1.2, все коды);
/// - кэши in-memory (hybridCache, inmemory:true): search 24 ч, movie 6 ч,
///   history 5 мин (TTL из init.conf); ошибки и auth_expired НЕ кэшируются (§1.4);
/// - ни один ответ не содержит cookie/ukey/signature, кроме POST /kinorium/login
///   (отдаёт cookie ЗАПРОСИВШЕМУ устройству — это его credential; пароль не сохраняется);
/// - деградация вместо падения (NFR-1): любой сбой → код по контракту, internal_error
///   только на необработанном исключении (stacktrace — в лог контейнера, без секретов).
///
/// Авторизация прокси отсутствует (закрытый контур, contracts §1.1).
/// </summary>
public class KinoriumController : BaseController
{
    /// <summary>Индекс ключей кэша для отладочных счётчиков в health (данные живут в hybridCache).</summary>
    static readonly ConcurrentDictionary<string, DateTimeOffset> CacheIndex = new();

    // Результат фоновой проверки upstream для health (TTL 5 мин, contracts §1.3 health).
    static string UpstreamStatus = "unknown";
    static DateTime UpstreamCheckedUtc = DateTime.MinValue;
    static readonly object UpstreamSync = new();

    static readonly string[] ValidStatuses = { "now", "done", "future", "never" };

    #region endpoints

    /// <summary>
    /// FR-29 (D22): CORS-preflight — OPTIONS /kinorium/{*rest} → 204 + заголовки (contracts §1.7).
    /// Ядро Lampac (middleware BaseMod) OPTIONS пропускает (NOTE 25.12.2026 — «+OPTIONS для CORS»).
    /// Catch-all {*rest} НЕ конфликтует с GET/POST-маршрутами: attribute-routing ASP.NET Core отдаёт
    /// catch-all низший приоритет (литеральные сегменты типа kinorium/health выигрывают), а
    /// [HttpOptions] ограничивает хендлер только OPTIONS-запросами.
    /// </summary>
    [HttpOptions]
    [Route("kinorium/{*rest}")]
    public IActionResult OptionsPreflight()
    {
        ApplyCorsHeaders(HttpContext.Response.Headers);
        return new StatusCodeResult(204);
    }

    [HttpGet]
    [Route("kinorium/health")]
    public IActionResult Health()
    {
        try
        {
            var conf = ModInit.conf;
            if (conf == null || !conf.enable)
                return Err(503, "disabled", "Модуль Kinorium выключен");

            // stateless: авторизации у health НЕТ (cookie приходит per-request в
            // X-Kinorium-Auth на data-эндпоинтах). Upstream-проба — публичный Search
            // БЕЗ cookie (M10 отменён: search публичен, трафик минимален, TTL 5 мин).
            TriggerUpstreamCheck();

            var resp = new JObject
            {
                ["ok"] = true,
                ["version"] = KinoriumClient.Version,
                ["upstream"] = UpstreamStatus,
                ["cache"] = new JObject
                {
                    ["search"] = CacheCount("kinorium:search:"),
                    ["movie"] = CacheCount("kinorium:movie:"),
                    ["history"] = CacheCount("kinorium:history:")
                }
            };

            return Raw(resp.ToString(Formatting.None));
        }
        catch (Exception ex)
        {
            Serilog.Log.Error(ex, "kinorium: health");
            return Err(500, "internal_error", "Внутренняя ошибка модуля Kinorium");
        }
    }

    [HttpGet]
    [Route("kinorium/search")]
    async public Task<IActionResult> Search(string str, string limit)
    {
        try
        {
            var disabled = DisabledGate();
            if (disabled != null)
                return disabled;

            // stateless-авторизация: cookie запроса из X-Kinorium-Auth (contracts §1.3)
            if (!AuthGate(out string cookie, out string fp8))
                return Err(401, "auth_required", "Нет заголовка X-Kinorium-Auth — войдите в Кинориум (настройки плагина)");

            if (string.IsNullOrWhiteSpace(str) || str.Length > 128)
                return Err(400, "invalid_params", "Параметр str обязателен (1–128 символов)");

            // M14: ручной parse — нечисловой limit должен давать НАШ 400 invalid_params
            // (а не авто-400 пайплайна ASP.NET без тела контракта)
            int lim = 5;
            if (limit != null)
            {
                if (!int.TryParse(limit.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out lim) || lim < 1 || lim > 10)
                    return Err(400, "invalid_params", "Параметр limit должен быть целым 1–10");
            }

            // ИЗОЛЯЦИЯ КЭША ПО ПОЛЬЗОВАТЕЛЯМ: ключ включает fp8 авторизации запроса
            // (contracts §1.4) — иначе юзер A увидел бы данные юзера B (user-блок).
            string key = CacheKey("kinorium:search", fp8, Uri.EscapeDataString(str.Trim().ToLowerInvariant()), lim.ToString(CultureInfo.InvariantCulture));
            string cached = CacheGet(key);
            if (cached != null)
                return Raw(cached);

            // W3-примечание: кэш search может содержать устаревший блок user (привязан к аккаунту
            // запроса). После смены cookie (другое устройство/вход) fp8 меняется — ключи
            // изолированы автоматически; TTL 24 ч саморассосётся.

            var json = await KinoriumClient.SearchAsync(str.Trim(), cookie).ConfigureAwait(false);

            var items = new List<SearchItem>();
            if (json["list"] is JArray list)
            {
                foreach (var t in list.OfType<JObject>())
                {
                    var item = NormalizeSearchItem(t);
                    if (item != null)
                        items.Add(item);
                }
            }

            var resp = new JObject
            {
                ["ok"] = true,
                ["query"] = str,
                ["items"] = JArray.FromObject(items.Take(lim).ToList()),
                // user — только если upstream отдал блок (авторизованный запрос)
                ["user"] = NormalizeUserBlock(json["user"])
            };

            string body = resp.ToString(Formatting.None);
            CacheSet(key, body, Conf().cache.search_min);
            return Raw(body);
        }
        catch (UpstreamException ex)
        {
            return MapUpstream(ex);
        }
        catch (Exception ex)
        {
            Serilog.Log.Error(ex, "kinorium: search");
            return Err(500, "internal_error", "Внутренняя ошибка модуля Kinorium");
        }
    }

    [HttpGet]
    [Route("kinorium/movie/{id}")]
    async public Task<IActionResult> Movie(string id)
    {
        try
        {
            var disabled = DisabledGate();
            if (disabled != null)
                return disabled;

            if (!AuthGate(out string cookie, out string fp8))
                return Err(401, "auth_required", "Нет заголовка X-Kinorium-Auth — войдите в Кинориум (настройки плагина)");

            if (!long.TryParse(id, NumberStyles.Integer, CultureInfo.InvariantCulture, out long movieId) || movieId <= 0)
                return Err(400, "invalid_params", "Параметр id должен быть целым числом больше 0");

            // ИЗОЛЯЦИЯ КЭША ПО ПОЛЬЗОВАТЕЛЯМ: fp8 авторизации в ключе (contracts §1.4)
            string key = CacheKey("kinorium:movie", fp8, movieId.ToString(CultureInfo.InvariantCulture));
            string cached = CacheGet(key);
            if (cached != null)
                return Raw(cached);

            var json = await KinoriumClient.TooltipAsync(movieId, cookie).ConfigureAwait(false);
            var result = json["result"] as JObject;
            if (result == null || !result.HasValues)
                return Err(404, "not_found", "Фильм не найден в Кинориуме: id=" + movieId);

            var movie = NormalizeMovie(result, movieId);

            // Обогащение user-блока: upstream movieTooltip НЕ содержит per-movie статус/рейтинг
            // пользователя (только user.mainComment/export) — status/rating/is_now берём из
            // user-map ответа Search по name_orig/name (contracts §1.3 примечание, data-model §1.1).
            // Любой сбой обогащения не влияет на ответ (movie валиден сам по себе).
            await EnrichUserFromSearch(movie, movieId, cookie).ConfigureAwait(false);

            var resp = new JObject
            {
                ["ok"] = true,
                ["movie"] = JToken.FromObject(movie)
            };

            string body = resp.ToString(Formatting.None);
            CacheSet(key, body, Conf().cache.movie_min);
            return Raw(body);
        }
        catch (UpstreamException ex)
        {
            return MapUpstream(ex);
        }
        catch (Exception ex)
        {
            Serilog.Log.Error(ex, "kinorium: movie " + id);
            return Err(500, "internal_error", "Внутренняя ошибка модуля Kinorium");
        }
    }

    [HttpGet]
    [Route("kinorium/history")]
    async public Task<IActionResult> History(string page = "1", string perpage = "25", string status = null)
    {
        try
        {
            var disabled = DisabledGate();
            if (disabled != null)
                return disabled;

            if (!AuthGate(out string cookie, out string fp8))
                return Err(401, "auth_required", "Нет заголовка X-Kinorium-Auth — войдите в Кинориум (настройки плагина)");

            // M14: ручной parse числовых параметров — наш 400 invalid_params вместо авто-400 пайплайна.
            // ФИКС CS0841/CS0136: локальные переменные НЕ объявляем под именами параметров
            // (page/perpage) — парсим сразу в pageN/perpageN и используем их во всём теле метода.
            if (!int.TryParse((page ?? "1").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int pageN) || pageN < 1)
                return Err(400, "invalid_params", "Параметр page должен быть целым ≥ 1");
            if (!int.TryParse((perpage ?? "25").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int perpageN) || perpageN < 1 || perpageN > 50)
                return Err(400, "invalid_params", "Параметр perpage должен быть целым 1–50");
            if (!string.IsNullOrEmpty(status) && !ValidStatus(status))
                return Err(400, "invalid_params", "Параметр status: now|done|future|never");

            // ИЗОЛЯЦИЯ КЭША ПО ПОЛЬЗОВАТЕЛЯМ: fp8 авторизации в ключе (contracts §1.4)
            string key = CacheKey("kinorium:history", fp8, pageN.ToString(CultureInfo.InvariantCulture), perpageN.ToString(CultureInfo.InvariantCulture), status ?? "");
            string cached = CacheGet(key);
            if (cached != null)
                return Raw(cached);

            var json = await KinoriumClient.StatusListAsync(pageN, perpageN, cookie).ConfigureAwait(false);
            var result = json["result"] as JObject;
            if (result == null)
                throw new UpstreamException("upstream_error", "getStatusList: upstream вернул пустой result", 0, null);

            // парсинг result.html на сервере (plan D2, contracts §2.4)
            var items = HistoryParser.Parse(result.Value<string>("html"));
            bool filtered = false;
            if (!string.IsNullOrEmpty(status))
            {
                // upstream-фильтрации по status нет (contracts §2.3) — фильтруем локально
                items = items.Where(i => i.status == status).ToList();
                filtered = true;
            }

            var counts = new JObject();
            var statuses = result["statuses"] as JObject;
            foreach (var s in ValidStatuses)
            {
                int? count = null;
                var st = statuses?[s];
                if (st != null)
                {
                    if (st.Type == JTokenType.Integer)
                        count = st.Value<int>();
                    else if (st is JObject so)
                        count = ParseInt(so["count"]);
                    else if (st.Type == JTokenType.String)
                        count = ParseInt(st);
                }
                counts[s] = new JObject { ["count"] = count };
            }

            var resp = new JObject
            {
                ["ok"] = true,
                // M3: при ?status=<фильтр> upstream total относится ко всей истории, а items
                // отфильтрованы локально — чтобы не врать клиенту, total приводим к фактической
                // выдаче (элементов после фильтрации на текущей странице); без фильтра — total upstream.
                ["total"] = filtered ? items.Count : (ParseInt(result["total"]) ?? items.Count),
                ["page"] = ParseInt(result["page"]) ?? pageN,
                ["perpage"] = ParseInt(result["perpage"]) ?? perpageN,
                ["items"] = JArray.FromObject(items),
                ["counts"] = counts
            };

            string body = resp.ToString(Formatting.None);
            CacheSet(key, body, Conf().cache.history_min);
            return Raw(body);
        }
        catch (UpstreamException ex)
        {
            return MapUpstream(ex);
        }
        catch (Exception ex)
        {
            Serilog.Log.Error(ex, "kinorium: history");
            return Err(500, "internal_error", "Внутренняя ошибка модуля Kinorium");
        }
    }

    [HttpPost]
    [Route("kinorium/status")]
    async public Task<IActionResult> SetStatus()
    {
        try
        {
            var disabled = DisabledGate();
            if (disabled != null)
                return disabled;

            if (!AuthGate(out string cookie, out string fp8))
                return Err(401, "auth_required", "Нет заголовка X-Kinorium-Auth — войдите в Кинориум (настройки плагина)");

            string bodyText;
            using (var reader = new StreamReader(Request.Body, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 1024, leaveOpen: true))
                bodyText = await reader.ReadToEndAsync().ConfigureAwait(false);

            JObject body;
            try
            {
                body = JObject.Parse(bodyText ?? "");
            }
            catch
            {
                return Err(400, "invalid_params", "Тело запроса должно быть валидным JSON-объектом");
            }

            // episode-level скоринг вне scope v1 (spec §4) — явный отказ, не игнор
            if (body["season"] != null && body["season"].Type != JTokenType.Null)
                return Err(400, "invalid_params", "Параметр season не поддерживается в v1 (episode-level скоринг вне scope)");
            if (body["episode_of"] != null && body["episode_of"].Type != JTokenType.Null)
                return Err(400, "invalid_params", "Параметр episode_of не поддерживается в v1");

            long movieId = ParseLong(body["movie_id"]) ?? 0;
            if (movieId <= 0)
                return Err(400, "invalid_params", "Поле movie_id обязательно (целое число > 0)");

            // status/comment — строго строки или null (нестроковый тип → наш 400, не 500)
            var statusToken = body["status"];
            string status = null;
            if (statusToken != null && statusToken.Type != JTokenType.Null)
            {
                if (statusToken.Type != JTokenType.String)
                    return Err(400, "invalid_params", "Поле status должно быть строкой: now|done|future|never");
                status = statusToken.Value<string>();
                if (string.IsNullOrWhiteSpace(status))
                    status = null;
                else if (!ValidStatus(status.Trim()))
                    return Err(400, "invalid_params", "Поле status: now|done|future|never");
                else
                    status = status.Trim();
            }

            int? rating = null;
            if (body["rating"] != null && body["rating"].Type != JTokenType.Null)
            {
                rating = ParseInt(body["rating"]);
                if (rating == null || rating < 1 || rating > 10)
                    return Err(400, "invalid_params", "Поле rating должно быть целым 1–10");
            }

            // guard upstream (contracts §2.5): хотя бы одно из status/rating непустое
            if (status == null && rating == null)
                return Err(400, "invalid_params", "Нужно указать хотя бы одно из полей status или rating");

            string comment = "";
            var commentToken = body["comment"];
            if (commentToken != null && commentToken.Type != JTokenType.Null)
            {
                if (commentToken.Type != JTokenType.String)
                    return Err(400, "invalid_params", "Поле comment должно быть строкой");
                comment = commentToken.Value<string>() ?? "";
            }

            var json = await KinoriumClient.SetStatusAsync(movieId, status, rating, comment, cookie, HttpContext.RequestAborted).ConfigureAwait(false);
            var result = json["result"] as JObject;

            // W3: инвалидация кэша карточки после записи — иначе GET movie вернёт
            // устаревший user-блок до истечения TTL (6 ч). IHybridCache.Remove нет —
            // пишем пустую строку с просроченным DateTimeOffset (CacheGet считает её промахом).
            // Ключ — с fp8 ТЕКУЩЕГО запроса (изоляция пользователей, contracts §1.4).
            CacheRemove(CacheKey("kinorium:movie", fp8, movieId.ToString(CultureInfo.InvariantCulture)));

            // состав upstream_result (new_badges/counters) — passthrough без гарантий (contracts §1.3)
            var resp = new JObject
            {
                ["ok"] = true,
                ["log_id"] = ParseLong(result?["log_id"]),
                ["upstream_result"] = new JObject
                {
                    ["new_badges"] = result?["new_badges"],
                    ["counters"] = result?["counters"]
                }
            };

            return Raw(resp.ToString(Formatting.None));
        }
        catch (UpstreamException ex)
        {
            return MapUpstream(ex);
        }
        catch (OperationCanceledException) when (HttpContext.RequestAborted.IsCancellationRequested)
        {
            // M8 (ревью 25.12.2026): клиент отменил запрос — ASP.NET Core тихо его завершает;
            // НЕ логируем как ошибку и не отвечаем мёртвому клиенту
            throw;
        }
        catch (Exception ex)
        {
            Serilog.Log.Error(ex, "kinorium: status (POST)");
            return Err(500, "internal_error", "Внутренняя ошибка модуля Kinorium");
        }
    }

    // NOTE (25.12.2026): ядро Lampac (middleware BaseMod) пропускает только GET/POST/HEAD
    // (+OPTIONS для CORS) — DELETE/PUT/PATCH молча отбрасываются (пустой 200 до routing).
    // Поэтому удаление статуса — через POST /kinorium/status/delete/{id} (не HTTP DELETE).
    [HttpPost]
    [Route("kinorium/status/delete/{id}")]
    async public Task<IActionResult> DeleteStatus(string id, string season)
    {
        try
        {
            var disabled = DisabledGate();
            if (disabled != null)
                return disabled;

            if (!AuthGate(out string cookie, out string fp8))
                return Err(401, "auth_required", "Нет заголовка X-Kinorium-Auth — войдите в Кинориум (настройки плагина)");

            if (!long.TryParse(id, NumberStyles.Integer, CultureInfo.InvariantCulture, out long movieId) || movieId <= 0)
                return Err(400, "invalid_params", "Параметр id должен быть целым числом больше 0");

            // season в v1 не используется (episode-level вне scope) — принимаем и игнорируем
            // (M14: string-типом, чтобы нечисловой season не давал авто-400 пайплайна)

            var json = await KinoriumClient.DelStatusAsync(movieId, cookie, HttpContext.RequestAborted).ConfigureAwait(false);
            var result = json["result"] as JObject;

            // W3: та же инвалидация кэша карточки после удаления статуса (ключ — с fp8 запроса)
            CacheRemove(CacheKey("kinorium:movie", fp8, movieId.ToString(CultureInfo.InvariantCulture)));

            string status = result?.Value<string>("status");
            if (string.IsNullOrWhiteSpace(status))
                status = null;

            var resp = new JObject
            {
                ["ok"] = true,
                // остаточные значения upstream прокидываем как есть (contracts §1.3 status/delete)
                ["status"] = status,
                ["rating"] = ParseInt(result?["rating"])
            };

            return Raw(resp.ToString(Formatting.None));
        }
        catch (UpstreamException ex)
        {
            return MapUpstream(ex);
        }
        catch (OperationCanceledException) when (HttpContext.RequestAborted.IsCancellationRequested)
        {
            throw; // M8: клиент отменил запрос — тихо завершаем (см. SetStatus)
        }
        catch (Exception ex)
        {
            Serilog.Log.Error(ex, "kinorium: status (delete " + id + ")");
            return Err(500, "internal_error", "Внутренняя ошибка модуля Kinorium");
        }
    }

    /// <summary>
    /// POST /kinorium/favorite — FR-26/FR-27 (v2.29): добавить/убрать объект из коллекций
    /// «Любимые фильмы»/«Любимые сериалы» (upstream addItemtoCollection/
    /// removeItemfromCollection, якорь — knrm.min.js функция I, разведано живьём 28.12.2026).
    ///
    /// - Тело: {movie_id:int&gt;0, is_serial:bool?=false, add:bool?=true};
    ///   obj_type = is_serial ? "serial" : "movie"; коллекция = special
    ///   'favorites' (фильмы) / 's_favorites' (сериалы, FR-27) — ulist_id ИННДИВИДУАЛЬЕН
    ///   per-user (§2.11, захардкодить нельзя); p_favorites и прочие special НЕ трогаем;
    /// - резолв ulist_id: ResolveFavoritesUlistId (collection_cache, plan D8) → fallback
    ///   ListCollection (собственные коллекции объекта: result.ulist[] → special==нужный);
    ///   не найден → 404 favorites_unavailable (человеческое сообщение);
    /// - add:true + ListCollection ДО вызова показал членство → already:true БЕЗ вызова
    ///   upstream (поведение сайта, функция I); addItemtoCollection с code 115/116
    ///   («уже в коллекции») → тоже already:true (успех);
    /// - ответ 200 {ok:true, already:bool}; ошибки upstream — тот же MapUpstream, что у
    ///   SetStatus (auth_expired/timeout/rate_limited/upstream_error);
    /// - после успешной записи — инвалидация кэшей lists (favorites/favorites_serial —
    ///   префикс ключа общий) и карточки movie (паттерн W3): иначе GET lists вернул бы
    ///   устаревший состав до lists_min (10 мин).
    /// </summary>
    [HttpPost]
    [Route("kinorium/favorite")]
    async public Task<IActionResult> SetFavorite()
    {
        try
        {
            var disabled = DisabledGate();
            if (disabled != null)
                return disabled;

            if (!AuthGate(out string cookie, out string fp8))
                return Err(401, "auth_required", "Нет заголовка X-Kinorium-Auth — войдите в Кинориум (настройки плагина)");

            string bodyText;
            using (var reader = new StreamReader(Request.Body, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 1024, leaveOpen: true))
                bodyText = await reader.ReadToEndAsync().ConfigureAwait(false);

            JObject body;
            try
            {
                body = JObject.Parse(bodyText ?? "");
            }
            catch
            {
                return Err(400, "invalid_params", "Тело запроса должно быть валидным JSON-объектом");
            }

            long movieId = ParseLong(body["movie_id"]) ?? 0;
            if (movieId <= 0)
                return Err(400, "invalid_params", "Поле movie_id обязательно (целое число > 0)");

            // is_serial/add — необязательные булевы (дефолты false/true); не-булев тип →
            // НАШ 400 (строго, как status/rating в SetStatus — не авто-500 пайплайна)
            bool isSerial = false;
            var isSerialToken = body["is_serial"];
            if (isSerialToken != null && isSerialToken.Type != JTokenType.Null)
            {
                var b = ParseBool(isSerialToken);
                if (b == null)
                    return Err(400, "invalid_params", "Поле is_serial должно быть булевым");
                isSerial = b.Value;
            }

            bool add = true;
            var addToken = body["add"];
            if (addToken != null && addToken.Type != JTokenType.Null)
            {
                var b = ParseBool(addToken);
                if (b == null)
                    return Err(400, "invalid_params", "Поле add должно быть булевым");
                add = b.Value;
            }

            string objType = isSerial ? "serial" : "movie";
            string special = isSerial ? "s_favorites" : "favorites";   // FR-27: коллекция по типу объекта

            long? userId = KinoriumClient.UserIdFromCookie(cookie);

            // ulist_id: collection_cache (план D8, кэш per-fp8) → fallback ListCollection
            long? ulistId = await ResolveFavoritesUlistId(cookie, fp8, userId, special).ConfigureAwait(false);
            JObject listJson = null;
            if (!ulistId.HasValue)
            {
                listJson = await KinoriumClient.ListCollectionAsync(objType, movieId, cookie, HttpContext.RequestAborted).ConfigureAwait(false);
                ulistId = FindUlistIdBySpecial(listJson["result"] as JObject, special);
            }

            if (!ulistId.HasValue)
                return Err(404, "favorites_unavailable", isSerial
                    ? "Kinorium: коллекция «Любимые сериалы» недоступна для этого аккаунта — откройте её на сайте kinorium.com и повторите"
                    : "Kinorium: коллекция «Любимые фильмы» недоступна для этого аккаунта — откройте её на сайте kinorium.com и повторите");

            // FR-26: членство ДО add известно только если звали ListCollection (fallback-путь):
            // уже в коллекции → already:true БЕЗ вызова upstream (сайт лишь правит UI, функция I)
            bool already = false;
            if (add && listJson != null)
                already = IsUlistInItems(listJson["result"] as JObject, movieId, ulistId.Value);

            if (!already)
            {
                var json = await KinoriumClient.AddItemToCollectionAsync(movieId, add, objType, ulistId.Value, cookie, HttpContext.RequestAborted).ConfigureAwait(false);
                // code 115/116 («уже в коллекции») — успех: уже в коллекции считаем already:true
                if (add && KinoriumClient.IsAlreadyInCollection(json))
                    already = true;

                // после РЕАЛЬНОЙ записи — инвалидация производных кэшей (паттерн W3)
                InvalidateFavoritesCaches(fp8);
                CacheRemove(CacheKey("kinorium:movie", fp8, movieId.ToString(CultureInfo.InvariantCulture)));
            }

            var resp = new JObject
            {
                ["ok"] = true,
                ["already"] = already
            };

            return Raw(resp.ToString(Formatting.None));
        }
        catch (UpstreamException ex)
        {
            return MapUpstream(ex);
        }
        catch (OperationCanceledException) when (HttpContext.RequestAborted.IsCancellationRequested)
        {
            throw; // M8: клиент отменил запрос — тихо завершаем (см. SetStatus)
        }
        catch (Exception ex)
        {
            Serilog.Log.Error(ex, "kinorium: favorite (POST)");
            return Err(500, "internal_error", "Внутренняя ошибка модуля Kinorium");
        }
    }

    /// <summary>
    /// FR-26/FR-27: поиск ulist_id по special в ответе ListCollection (result.ulist[]:
    /// {ulist_id, special, …}). ТОЧНОЕ совпадение special (OrdinalIgnoreCase):
    /// 'favorites' («Любимые фильмы») / 's_favorites' («Любимые сериалы»); p_favorites
    /// и прочие special-ключи НЕ трогаем (§2.11/§2.13). Не найден → null.
    /// </summary>
    static long? FindUlistIdBySpecial(JObject listResult, string special)
    {
        var ulists = listResult?["ulist"] as JArray;
        if (ulists == null)
            return null;

        foreach (var u in ulists.OfType<JObject>())
        {
            if (!string.Equals(u.Value<string>("special") ?? "", special, StringComparison.OrdinalIgnoreCase))
                continue;

            long? id = ParseLong(u["ulist_id"]);
            if (id.HasValue && id.Value > 0)
                return id;
        }

        return null;
    }

    /// <summary>
    /// FR-26: членство объекта в коллекции по данным ListCollection (result.items:
    /// {"&lt;obj_id&gt;": [ulist_ids…]}): присутствует ли нужные ulist_id в списке
    /// коллекций объекта. Точное числовое сравнение; нет данных → false.
    /// </summary>
    static bool IsUlistInItems(JObject listResult, long movieId, long ulistId)
    {
        var items = listResult?["items"] as JObject;
        var ids = items?[movieId.ToString(CultureInfo.InvariantCulture)] as JArray;
        if (ids == null)
            return false;

        foreach (var t in ids)
        {
            if (ParseLong(t) == ulistId)
                return true;
        }

        return false;
    }

    /// <summary>
    /// FR-26/FR-27: после успешной записи в favorites — инвалидация кэшей lists ОБЕИХ
    /// favorites-коллекций: ключ kinorium:lists:&lt;fp8&gt;:favorites… общим префиксом
    /// накрывает и 'favorites', и 'favorites_serial' (StartsWith). Иначе GET lists/
    /// favorites[_serial] вернул бы устаревший состав до lists_min (10 мин) — интеграционный
    /// тест и UI увидели бы старый total/items. collcache (ulist_id) НЕ трогаем — id
    /// коллекций при добавлении/удалении элемента не меняются.
    /// </summary>
    void InvalidateFavoritesCaches(string fp8)
    {
        string prefix = CacheKey("kinorium:lists", fp8, "favorites");
        foreach (var kv in CacheIndex.ToArray())
        {
            if (kv.Key.StartsWith(prefix, StringComparison.Ordinal))
                CacheRemove(kv.Key);
        }
    }

    /// <summary>
    /// POST /kinorium/login — вход в Кинориум по email/паролю из настроек плагина
    /// (contracts §1.3 login; upstream authInternal — §2.8).
    ///
    /// - Тело: {email, password}. Валидация: email — строка с '@' (≤254),
    ///   password — непустая строка (≤1024); иначе 400 invalid_params.
    /// - Rate-limit: in-memory sliding-window, ≤5 попыток / 10 мин на IP
    ///   (RemoteIpAddress; XFF игнорируется — W3-ревью); при превышении 429 rate_limited.
    /// - STATELESS: на сервере НИЧЕГО НЕ СОХРАНЯЕТСЯ. Успех — значение cookie auth
    ///   (urlencoded JSON) возвращается клиенту: {ok:true, auth:"&lt;cookie&gt;", fingerprint:"fp8"};
    ///   плагин хранит её в Lampa.Storage устройства и несёт в X-Kinorium-Auth.
    /// - Ошибка входа: 401 {ok:false, error:{code:'auth_failed'|'confirm_email', message}};
    ///   timeout → 504 upstream_timeout; 5xx upstream → 502 upstream_error; 429 → 429.
    /// - auth.json не требуется и не используется; при enable:false → 503 disabled.
    /// - НЕ кэшируется. Пароль не логируется и не сохраняется (NFR-3).
    /// </summary>
    [HttpPost]
    [Route("kinorium/login")]
    async public Task<IActionResult> Login()
    {
        try
        {
            var conf = ModInit.conf;
            if (conf == null || !conf.enable)
                return Err(503, "disabled", "Модуль Kinorium выключен");

            string bodyText;
            using (var reader = new StreamReader(Request.Body, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 1024, leaveOpen: true))
                bodyText = await reader.ReadToEndAsync().ConfigureAwait(false);

            JObject body;
            try
            {
                body = JObject.Parse(bodyText ?? "");
            }
            catch
            {
                // тело запроса содержит пароль — НЕ логируем
                return Err(400, "invalid_params", "Тело запроса должно быть валидным JSON-объектом");
            }

            var emailToken = body["email"];
            string email = emailToken != null && emailToken.Type == JTokenType.String
                ? (emailToken.Value<string>() ?? "").Trim()
                : null;
            if (string.IsNullOrEmpty(email) || email.Length > 254)
                return Err(400, "invalid_params", "Поле email обязательно (строка, ≤254 символа)");
            int at = email.IndexOf('@');
            if (at <= 0 || at == email.Length - 1)
                return Err(400, "invalid_params", "Поле email должно быть адресом с @");

            var passwordToken = body["password"];
            string password = passwordToken != null && passwordToken.Type == JTokenType.String
                ? passwordToken.Value<string>()
                : null;
            if (string.IsNullOrEmpty(password) || password.Length > 1024)
                return Err(400, "invalid_params", "Поле password обязательно (строка, ≤1024 символа)");

            // rate-limit до upstream-вызова (невалидные запросы квоту не тратят)
            if (!LoginRateLimit(ClientIp()))
                return Err(429, "rate_limited", "Слишком много попыток входа — подождите 10 минут");

            var result = await KinoriumClient.LoginAsync(email, password, HttpContext.RequestAborted).ConfigureAwait(false);

            // stateless: НА СЕРВЕРЕ НИЧЕГО НЕ СОХРАНЯЕТСЯ — значение cookie уходит
            // клиенту, плагин хранит её в Lampa.Storage устройства (kinorium_auth)
            // и несёт в заголовке X-Kinorium-Auth (contracts §1.3 login).
            // Ответ содержит саму cookie (это credential устройства владельца запроса;
            // по закрытому контуру §1.1). В логах — только fingerprint (NFR-3).
            var resp = new JObject
            {
                ["ok"] = true,
                ["auth"] = result.cookie,
                ["fingerprint"] = result.fingerprint
            };

            Serilog.Log.Information("kinorium: login response sent, fingerprint={Fingerprint}", result.fingerprint);

            return Raw(resp.ToString(Formatting.None));
        }
        catch (UpstreamException ex)
        {
            // коды входа: auth_failed/confirm_email → 401; прочее — как в MapUpstream
            switch (ex.Code)
            {
                case "auth_failed":
                case "confirm_email":
                    return Err(401, ex.Code, ex.Message, null);
                case "timeout":
                    return Err(504, "upstream_timeout", "Кинориум не ответил за отведённое время", null);
                case "rate_limited":
                    return Err(429, "rate_limited", "Слишком много запросов к Кинориуму — повторите позже", null);
                default:
                    return Err(502, "upstream_error", "Ошибка Кинориума (upstream)", ex.Details);
            }
        }
        catch (OperationCanceledException) when (HttpContext.RequestAborted.IsCancellationRequested)
        {
            throw; // M8: клиент отменил запрос — тихо завершаем (см. SetStatus)
        }
        catch (Exception ex)
        {
            // пароль/тело запроса в лог НЕ попадают (ex из валидации/записи файла)
            Serilog.Log.Error(ex, "kinorium: login");
            return Err(500, "internal_error", "Внутренняя ошибка модуля Kinorium");
        }
    }

    #endregion

    #region списки Кинориума (v2.29 «Списки Кинориума в меню Lampa», contracts §1)

    /// <summary>Максимум perpage для списков — максимум upstream (проверено 28.12.2026; NFR-9).</summary>
    const int ListsPerpageMax = 50;

    /// <summary>
    /// FR-27: коллекции «Любимые» — favorites («Любимые фильмы», special 'favorites') и
    /// favorites_serial («Любимые сериалы», special 's_favorites'). Обеим коллекциям
    /// НЕ применимы годы/сортировка/тип (myCollection без фильтров — игнор, НЕ ошибка),
    /// обе резолвятся через collection_cache (plan D8) и деградируют в пустой список (NFR-8).
    /// </summary>
    static bool IsFavoritesList(string listName)
        => listName == "favorites" || listName == "favorites_serial";

    /// <summary>
    /// GET /kinorium/lists/{list} — списки Кинориума (фича v2.29, contracts §1):
    /// list ∈ future|done|favorites|favorites_serial (FR-27 — «Любимые сериалы»);
    /// page ≥ 1; perpage 1–50 (default 50);
    /// years_min/years_max — необязательный фильтр годов 1900–2100 (FR-20/D14):
    /// мин ≤ макс, иначе 400; не-цлые/вне диапазона → 400 invalid_params;
    /// order — необязательная сортировка date|year|-year (FR-21/D15): строгий allowlist,
    /// прочее → 400 invalid_params; default date (дата статуса);
    /// type — необязательный фильтр типа контента all|movie|serial (FR-24/D17): строгий
    /// allowlist, прочее → 400 invalid_params; default all.
    ///
    /// - future/done → KinoriumClient.StatusListByFilterAsync + ListParser (total = result.total);
    ///   годы пробрасываются upstream (фильтрация СЕРВЕРНАЯ — пагинация/total корректны;
    ///   проверено живьём 28.12.2026: future 371 → 2020-е 146, 2026 12, 2000-е 67);
    ///   order тоже пробрасывается upstream (year = новые первыми, -year = старые первыми —
    ///   проверено живьём 28.12.2026);
    /// - type≠all → UPSTREAM тип НЕ фильтрует (проверено живьём 28.12.2026: obj_type=movie/
    ///   serial/film, type_movie, filter[obj_type][] — все дают total=372 без фильтра) →
    ///   FULL-SCAN на прокси (FetchTypeScanAsync ниже): страницы списка тянутся последовательно
    ///   через StatusListByFilterAsync (Gate глобальный — 1 запрос/с), full-список фильтруется
    ///   по is_serial и режется по page/perpage; честные total/page/perpage — ПОСЛЕ фильтрации;
    /// - favorites/favorites_serial (FR-27) → резолв ulist_id из collection_cache
    ///   (plan D8, per-fp8; special 'favorites'/'s_favorites') → MyCollectionAsync
    ///   (total = result.count); «Неверный запрос» → ОДИН повторный резолв collcache;
    ///   years_min/years_max, order и type для коллекций favorites ИГНОРИРУЮТСЯ (myCollection
    ///   без фильтра годов/сортировки/типа — НЕ ошибка);
    /// - кэши: kinorium:lists:&lt;fp8&gt;:&lt;list&gt;:&lt;page&gt;:&lt;perpage&gt;:&lt;ymin&gt;-&lt;ymax&gt;:&lt;order&gt;:&lt;type&gt;
    ///   (cache.lists_min, 10 мин; пустые границы → '-'; пустые order → 'date'; пустые type →
    ///   'all'; FR-20/FR-21/FR-24-суффиксы) и kinorium:listscan:&lt;fp8&gt;:&lt;list&gt;:&lt;ymin&gt;-&lt;ymax&gt;:&lt;order&gt;:&lt;type&gt;
    ///   (то же TTL lists_min — full-список ПОСЛЕ фильтрации по типу; суффиксы годов/сортировки
    ///   ОБЯЗАТЕЛЬНЫ: scan тянется С теми же years/order — иначе разные фильтры collide в кэше;
    ///   contracts §1 фиксирует укороченный ключ &lt;fp8&gt;:&lt;list&gt;:&lt;type&gt; — уточнение план D17)
    ///   и kinorium:collcache:&lt;fp8&gt; (cache.collcache_min, 6 ч); ошибки НЕ кэшируются
    ///   (валидация годов/сортировки/типа — ДО чтения кэша); scan-кэш и lists-кэш инвалидируются
    ///   ТОЛЬКО TTL-ом (как остальные кэши модуля);
    /// - COLD-СТОИМОСТЬ type≠all (холодный кэш): ceil(total/50) upstream-вызовов × 1/с Gate
    ///   (future 372 → 8 вызовов ≈ 8–9 с; done 1334 → 27 вызовов ≈ 27–30 с; cap 40 страниц ≈
    ///   40 с) — клиентский таймаут плагина 15 с покрывает future; для done холодный запрос
    ///   может упереться в таймаут клиента (деградация: повтор — уже из кэша);
    /// - пустой список (в т.ч. favorites без ulist_id / count=0) → 200 {total:0, items:[]}
    ///   — НЕ 404 и НЕ auth_expired (NFR-8);
    /// - авторизация обязательна (401 auth_required); валидация параметров — принудительно
    ///   на сервере (400 invalid_params, NFR-9); в логах — только fingerprint (NFR-3).
    /// </summary>
    [HttpGet]
    [Route("kinorium/lists/{list}")]
    async public Task<IActionResult> Lists(string list, string page = "1", string perpage = "50",
        string years_min = null, string years_max = null, string order = null, string type = null)
    {
        try
        {
            var disabled = DisabledGate();
            if (disabled != null)
                return disabled;

            if (!AuthGate(out string cookie, out string fp8))
                return Err(401, "auth_required", "Нет заголовка X-Kinorium-Auth — войдите в Кинориум (настройки плагина)");

            // NFR-9: список строго future|done|favorites|favorites_serial (строчные;
            // favorites_serial — FR-27, «Любимые сериалы»); не-цлые/вне диапазона
            // page/perpage → НАШ 400 invalid_params (не авто-400 пайплайна ASP.NET — M14)
            string listName = (list ?? "").Trim().ToLowerInvariant();
            if (listName != "future" && listName != "done" && !IsFavoritesList(listName))
                return Err(400, "invalid_params", "Параметр list должен быть future|done|favorites|favorites_serial");

            if (!int.TryParse((page ?? "1").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int pageN) || pageN < 1)
                return Err(400, "invalid_params", "Параметр page должен быть целым ≥ 1");
            if (!int.TryParse((perpage ?? "50").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int perpageN) || perpageN < 1 || perpageN > ListsPerpageMax)
                return Err(400, "invalid_params", "Параметр perpage должен быть целым 1–" + ListsPerpageMax.ToString(CultureInfo.InvariantCulture));

            // FR-20 (contracts §1): years_min/years_max — необязательные целые 1900–2100,
            // мин ≤ макс; не-цлые/вне диапазона/мин>макс → 400 invalid_params. Валидация
            // ДО чтения кэша → ошибки валидации НЕ кэшируются. Применимы к future/done
            // (проброс в upstream getStatusList); для favorites игнорируются (myCollection
            // без фильтра годов — НЕ ошибка).
            int? yearsMin = null, yearsMax = null;
            if (!IsFavoritesList(listName))
            {
                if (!TryParseYear(years_min, out yearsMin, out string yearsErr))
                    return Err(400, "invalid_params", yearsErr);
                if (!TryParseYear(years_max, out yearsMax, out yearsErr))
                    return Err(400, "invalid_params", yearsErr);
                if (yearsMin.HasValue && yearsMax.HasValue && yearsMin.Value > yearsMax.Value)
                    return Err(400, "invalid_params", "Параметр years_min должен быть ≤ years_max");
            }

            // FR-21 (contracts §1, D15): order — необязательная сортировка, СТРОГОЙ allowlist
            // {date, year, -year} (прочие значения у upstream не тестировались → 400).
            // date = дата статуса (дефолт сайта); year = новые первыми; -year = старые первыми
            // (проверено живьём 28.12.2026). Применима к future/done (проброс в getStatusList);
            // для favorites игнорируется (myCollection без сортировки — НЕ ошибка).
            // orderNorm: future/done → валидное значение (дефолт 'date'); favorites → null.
            string orderNorm = null;
            if (!IsFavoritesList(listName))
            {
                orderNorm = string.IsNullOrWhiteSpace(order) ? "date" : order.Trim();
                if (orderNorm != "date" && orderNorm != "year" && orderNorm != "-year")
                    return Err(400, "invalid_params", "Параметр order должен быть date|year|-year");
            }

            // FR-24 (contracts §1, D17): type — необязательный фильтр типа контента, СТРОГИЙ
            // allowlist {all, movie, serial}. Upstream тип НЕ фильтрует (проверено живьём
            // 28.12.2026) → при type≠all FULL-SCAN на прокси (FetchTypeScanAsync). Применим
            // к future/done; для favorites игнорируется (myCollection — НЕ ошибка).
            // typeNorm: future/done → валидное значение (дефолт 'all'); favorites → null.
            string typeNorm = null;
            if (!IsFavoritesList(listName))
            {
                typeNorm = string.IsNullOrWhiteSpace(type) ? "all" : type.Trim();
                if (typeNorm != "all" && typeNorm != "movie" && typeNorm != "serial")
                    return Err(400, "invalid_params", "Параметр type должен быть all|movie|serial");
            }

            // ИЗОЛЯЦИЯ КЭША ПО ПОЛЬЗОВАТЕЛЯМ: fp8 авторизации в ключе (contracts §1.4/§1.5)
            // FR-20: += суффикс годов '<ymin>-<ymax>' (пустые → '-'): разные фильтры —
            // разные записи кэша; для favorites годы всегда null → '--' (стабилен).
            // FR-21: += суффикс order (contracts §1.5: пустые order → 'date'); для favorites
            // order всегда null → 'date' (кэш-запись одна на все order — контент не зависит).
            // FR-24: += суффикс type (contracts §1: пустой type → 'all'); для favorites
            // type всегда null → 'all' (кэш-запись одна на все type — контент не зависит).
            string yearsSuffix = (yearsMin.HasValue ? yearsMin.Value.ToString(CultureInfo.InvariantCulture) : "-")
                + "-" + (yearsMax.HasValue ? yearsMax.Value.ToString(CultureInfo.InvariantCulture) : "-");
            string orderSuffix = orderNorm ?? "date";
            string typeSuffix = typeNorm ?? "all";
            string key = CacheKey("kinorium:lists", fp8, listName,
                pageN.ToString(CultureInfo.InvariantCulture), perpageN.ToString(CultureInfo.InvariantCulture),
                yearsSuffix, orderSuffix, typeSuffix);
            string cached = CacheGet(key);
            if (cached != null)
                return Raw(cached);

            long? userId = KinoriumClient.UserIdFromCookie(cookie);

            int total = 0;
            string html = null;
            List<KinoriumListItem> scanned = null;

            if (IsFavoritesList(listName))
            {
                // favorites/favorites_serial: ulist_id per-user (collection_cache) → myCollection (plan D8).
                // FR-27: special = 'favorites' (фильмы) / 's_favorites' (сериалы); кэш-ключ lists
                // включает имя списка → записи двух коллекций не пересекаются.
                string special = listName == "favorites_serial" ? "s_favorites" : "favorites";
                long? ulistId = await ResolveFavoritesUlistId(cookie, fp8, userId, special).ConfigureAwait(false);
                if (ulistId.HasValue)
                {
                    var result = await FetchMyCollectionAsync(ulistId.Value, pageN, perpageN, cookie, fp8, userId, special).ConfigureAwait(false);
                    html = result.Value<string>("html");
                    total = ParseInt(result["count"]) ?? 0;
                }
                // нет ulist_id → 200 {total:0, items:[]} (NFR-8: пустой список — НЕ ошибка)
            }
            else if (typeNorm != null && typeNorm != "all")
            {
                // FR-24/D17: type≠all → FULL-SCAN (upstream тип не фильтрует — проверено
                // живьём 28.12.2026). COLD-СТОИМОСТЬ: ceil(total/50) вызовов × 1/с Gate
                // (future ≈ 8–9 с, done ≈ 27–30 с, cap 40 страниц ≈ 40 с; клиентский таймаут
                // плагина 15 с покрывает future; для done холодный запрос может упереться в
                // таймаут — повтор уже из кэша listscan). Scan-кэш и lists-кэш инвалидируются
                // только TTL-ом (cache.lists_min). Ошибки upstream — ПРОБРАСИВАЮТСЯ (auth_expired
                // не маскируем пустым списком; contracts §1.4).
                scanned = await FetchTypeScanAsync(listName, typeNorm, yearsMin, yearsMax, orderNorm,
                    fp8, userId, cookie).ConfigureAwait(false);
                total = scanned.Count;
                long skip = (long)(pageN - 1) * perpageN;   // long: page=10⁹ × perpage=50 не переполняет int
                var pageItems = skip >= scanned.Count
                    ? new List<KinoriumListItem>()
                    : scanned.Skip((int)skip).Take(perpageN).ToList();

                var respScan = new JObject
                {
                    ["ok"] = true,
                    ["list"] = listName,
                    ["total"] = total,          // ЧЕСТНЫЙ total — количество ПОСЛЕ фильтрации по типу
                    ["page"] = pageN,
                    ["perpage"] = perpageN,
                    ["items"] = JArray.FromObject(pageItems)
                };
                string bodyScan = respScan.ToString(Formatting.None);
                CacheSet(key, bodyScan, Conf().cache.lists_min);
                return Raw(bodyScan);
            }
            else
            {
                var json = await KinoriumClient.StatusListByFilterAsync(listName, pageN, perpageN, userId, cookie,
                    yearsMin: yearsMin, yearsMax: yearsMax, order: orderNorm).ConfigureAwait(false);
                var result = json["result"] as JObject;
                if (result == null)
                    throw new UpstreamException("upstream_error", "getStatusList: upstream вернул пустой result", 0, null);

                html = result.Value<string>("html");
                total = ParseInt(result["total"]) ?? 0;
            }

            var items = ListParser.ParseStatusListItems(html);

            // Битые дивы парсер пропускает, но если upstream отдал НЕПУСТОЙ html и total>0,
            // а разобран НОЛЬ элементов — это изменившаяся разметка, а не пустой список:
            // contracts §1.4/§4.1 → 502 upstream_error (не 500, не «пусто как у пустого списка»).
            if (items.Count == 0 && total > 0 && !string.IsNullOrWhiteSpace(html))
                throw new UpstreamException("upstream_error", "Kinorium: разметка элементов списков не распознана (изменился формат result.html)", 0, null);

            var resp = new JObject
            {
                ["ok"] = true,
                ["list"] = listName,
                ["total"] = total,
                ["page"] = pageN,
                ["perpage"] = perpageN,
                ["items"] = JArray.FromObject(items)
            };

            string body = resp.ToString(Formatting.None);
            CacheSet(key, body, Conf().cache.lists_min);
            return Raw(body);
        }
        catch (UpstreamException ex)
        {
            return MapUpstream(ex);
        }
        catch (Exception ex)
        {
            Serilog.Log.Error(ex, "kinorium: lists");
            return Err(500, "internal_error", "Внутренняя ошибка модуля Kinorium");
        }
    }

    /// <summary>
    /// FR-24/D17 (contracts §1 `type`): FULL-SCAN списка для фильтрации по типу контента.
    /// Upstream getStatusList тип НЕ фильтрует (проверено живьём 28.12.2026: obj_type=movie/
    /// serial/film, type_movie, filter[obj_type][] — все дают total=372 без фильтра) →
    /// прокси сам тянет ВСЕ страницы списка (perpage=50 — максимум upstream, минимум вызовов),
    /// склеивает элементы, фильтрует по is_serial (movie → !is_serial; serial → is_serial)
    /// и кладёт full-список В КЭШ: kinorium:listscan:&lt;fp8&gt;:&lt;list&gt;:&lt;ymin&gt;-&lt;ymax&gt;:&lt;order&gt;:&lt;type&gt;
    /// (TTL cache.lists_min — те же 10 мин, что и lists-кэш; инвалидация только TTL-ом).
    /// Суффиксы годов/сортировки в ключе ОБЯЗАТЕЛЬНЫ: scan тянется С ТЕМИ ЖЕ years/order
    /// (фильтры upstream) — без них разные фильтры collided в одной записи кэша (уточнение
    /// укороченного ключа contracts §1; план D17).
    ///
    /// COLD-СТОИМОСТЬ: ceil(total/50) последовательных вызовов StatusListByFilterAsync через
    /// ГЛОБАЛЬНЫЙ Gate (1 запрос/с): future 372 → 8 вызовов ≈ 8–9 с; done 1334 → 27 ≈ 27–30 с;
    /// cap ScanPageCap=40 страниц (≈ 40 с, 2000 элементов — покрывает done с запасом).
    /// Клиентский таймаут плагина 15 с покрывает future; для done холодный запрос может
    /// упереться в таймаут клиента (деградация: повторный запрос — уже из кэша).
    ///
    /// Ошибки upstream ПРОБРАСЫВАЮТСЯ как есть (auth_expired не маскируем пустым списком —
    /// contracts §1.4; UpstreamException маппит общий catch маршрута Lists). Битая разметка
    /// непустой страницы → 502 upstream_error (тот же гейт, что и у одиночной страницы).
    /// Пустой/протухший upstream-total (0) → пустой список (NFR-8), скан не запускается.
    /// </summary>
    async Task<List<KinoriumListItem>> FetchTypeScanAsync(string listName, string typeNorm,
        int? yearsMin, int? yearsMax, string orderNorm, string fp8, long? userId, string cookie)
    {
        const int ScanPageCap = 40;   // cap страниц full-scan (≈ 2000 элементов; done=1334 → 27)

        string yearsSuffix = (yearsMin.HasValue ? yearsMin.Value.ToString(CultureInfo.InvariantCulture) : "-")
            + "-" + (yearsMax.HasValue ? yearsMax.Value.ToString(CultureInfo.InvariantCulture) : "-");
        string scanKey = CacheKey("kinorium:listscan", fp8, listName, yearsSuffix,
            orderNorm ?? "date", typeNorm);

        string scanCached = CacheGet(scanKey);
        if (scanCached != null)
        {
            try
            {
                var cachedItems = JsonConvert.DeserializeObject<List<KinoriumListItem>>(scanCached);
                if (cachedItems != null) return cachedItems;
            }
            catch
            {
                // битый/устаревший формат кэша — сканируем заново (кэш оптимизация, не данные)
            }
        }

        // страница 1 (perpage=50 — максимум) → upstream-total для расчёта числа страниц скана
        var first = await KinoriumClient.StatusListByFilterAsync(listName, 1, ListsPerpageMax, userId, cookie,
            yearsMin: yearsMin, yearsMax: yearsMax, order: orderNorm).ConfigureAwait(false);
        var firstResult = first["result"] as JObject;
        if (firstResult == null)
            throw new UpstreamException("upstream_error", "getStatusList: upstream вернул пустой result", 0, null);

        int upTotal = ParseInt(firstResult["total"]) ?? 0;
        var all = ListParser.ParseStatusListItems(firstResult.Value<string>("html"));

        if (upTotal > 0 && all.Count == 0 && !string.IsNullOrWhiteSpace(firstResult.Value<string>("html")))
            throw new UpstreamException("upstream_error", "Kinorium: разметка элементов списков не распознана (изменился формат result.html)", 0, null);

        // последующие страницы — ПОСЛЕДОВАТЕЛЬНО (Gate глобальный: 1 запрос/с — параллель
        // не ускорит и только занял бы очередь других пользователей модуля)
        int pages = upTotal > 0 ? (int)Math.Ceiling(upTotal / (double)ListsPerpageMax) : 0;
        if (pages > ScanPageCap) pages = ScanPageCap;
        for (int p = 2; p <= pages; p++)
        {
            var json = await KinoriumClient.StatusListByFilterAsync(listName, p, ListsPerpageMax, userId, cookie,
                yearsMin: yearsMin, yearsMax: yearsMax, order: orderNorm).ConfigureAwait(false);
            var result = json["result"] as JObject;
            if (result == null) break;   // битый ответ средней страницы — не роняем скан (данные частичны, но total честный по факту)
            var pageHtml = result.Value<string>("html");
            var pageItems = ListParser.ParseStatusListItems(pageHtml);
            if (pageItems.Count == 0 && !string.IsNullOrWhiteSpace(pageHtml))
                throw new UpstreamException("upstream_error", "Kinorium: разметка элементов списков не распознана (изменился формат result.html)", 0, null);
            // пустая html средней страницы при growing total — допустимый дрейф списков
            // (элементы удалены между запросами): страница просто даёт 0 элементов
            all.AddRange(pageItems);
        }

        // фильтрация по типу: movie → !is_serial; serial → is_serial (is_serial парсером
        // из data-isSerial; персоны mixtype=persona отбрасываются самим ListParser)
        var filtered = all.Where(i => typeNorm == "movie" ? !i.is_serial : i.is_serial).ToList();

        Serilog.Log.Information("kinorium: lists type-scan list={List} type={Type} pages={Pages} scanned={Scanned} filtered={Filtered} fp={Fingerprint}",
            listName, typeNorm, pages, all.Count, filtered.Count, fp8);

        CacheSet(scanKey, JsonConvert.SerializeObject(filtered), Conf().cache.lists_min);
        return filtered;
    }

    /// <summary>
    /// FR-20 (contracts §1): необязательный параметр года → int 1900–2100.
    /// null/пусто → true + value=null (фильтр не задан); не-целое/вне диапазона →
    /// false + сообщение для 400 invalid_params.
    /// </summary>
    static bool TryParseYear(string raw, out int? value, out string error)
    {
        value = null;
        error = null;
        if (string.IsNullOrWhiteSpace(raw)) return true;
        if (!int.TryParse(raw.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int v) || v < 1900 || v > 2100)
        {
            error = "Параметр года должен быть целым 1900–2100";
            return false;
        }
        value = v;
        return true;
    }

    /// <summary>
    /// Резолв ulist_id коллекции favorites (plan D8, contracts §2.11):
    /// collection_cache встроен в result.html ЛЮБОГО ответа getStatusList — берём вызовом
    /// 'future' с perpage=1 (минимум трафика), fallback — 'done' (пустой future-список может
    /// не содержать дива). Кэш kinorium:collcache:&lt;fp8&gt; TTL cache.collcache_min (6 ч);
    /// кэшируем РАЗОБРАННЫЙ ulist[] (если див найден), даже без favorites — состав
    /// коллекций меняется редко (кэш ОБЩИЙ для всех special: хранится весь ulist[],
    /// фильтр special применяется при чтении). Не нашли/не разобрали → null → пустой
    /// список (NFR-8).
    /// FR-27: special — 'favorites' («Любимые фильмы», фильтр obj_type=='movie' — прежний
    /// контракт §2.11) или 's_favorites' («Любимые сериалы», obj_type НЕ фильтруем —
    /// не проверен живьём; см. ListParser.FindUlistBySpecial).
    /// </summary>
    async Task<long?> ResolveFavoritesUlistId(string cookie, string fp8, long? userId, string special = "favorites")
    {
        string key = CacheKey("kinorium:collcache", fp8);
        // obj_type-фильтр: только для 'favorites' (контракт §2.11); для 's_favorites' — null
        string objTypeFilter = string.Equals(special, "favorites", StringComparison.OrdinalIgnoreCase) ? "movie" : null;

        string cached = CacheGet(key);
        if (cached != null)
        {
            try
            {
                var cachedEntries = JsonConvert.DeserializeObject<List<UlistEntry>>(cached);
                return ListParser.FindUlistBySpecial(cachedEntries, special, objTypeFilter);
            }
            catch
            {
                // битый/устаревший формат кэша — резолвим заново (кэш оптимизация, не данные)
            }
        }

        string[] probes = { "future", "done" };
        for (int i = 0; i < probes.Length; i++)
        {
            try
            {
                var json = await KinoriumClient.StatusListByFilterAsync(probes[i], 1, 1, userId, cookie).ConfigureAwait(false);
                var result = json["result"] as JObject;
                var entries = ListParser.ParseCollectionCache(result?.Value<string>("html"));
                if (entries.Count == 0)
                    continue;   // дива нет в этом ответе — пробуем следующий источник

                CacheSet(key, JsonConvert.SerializeObject(entries), Conf().cache.collcache_min);
                return ListParser.FindUlistBySpecial(entries, special, objTypeFilter);
            }
            catch (UpstreamException ex)
            {
                // Протухшая сессия/таймаут/лимит — ПРОБРАСИВАЕМ: иначе замаскируем auth_expired
                // пустым списком (контракт §1.4: auth_expired — только явные маркеры сессии).
                if (ex.Code == "auth_expired" || ex.Code == "timeout" || ex.Code == "rate_limited")
                    throw;

                // Первый пробник упал — пробуем второй; второй упал → пустой список (NFR-8, деградация)
                Serilog.Log.Warning("kinorium: lists/{Special} — резолв collcache по '{Probe}' не удался: {Code}", special, probes[i], ex.Code);
                if (i == 0)
                    continue;
                return null;
            }
        }

        return null;
    }

    /// <summary>
    /// myCollection с ОДНИМ повтором при «Неверный запрос» (plan D8): инвалидируем кэш
    /// collcache → перерезолвляем ulist_id → повторяем вызов (итого ≤3 upstream-вызова
    /// на холодном кэше: collcache + myCollection + возможный повтор). Если ulist_id не
    /// изменился — не зацикливаемся, отдаём ошибку upstream (502 upstream_error).
    /// FR-27: special — для перерезолва той же коллекции ('favorites'/'s_favorites').
    /// </summary>
    async Task<JObject> FetchMyCollectionAsync(long ulistId, int page, int perpage, string cookie, string fp8, long? userId, string special = "favorites")
    {
        try
        {
            var json = await KinoriumClient.MyCollectionAsync(ulistId, page, perpage, cookie).ConfigureAwait(false);
            var result = json["result"] as JObject;
            if (result == null)
                throw new UpstreamException("upstream_error", "myCollection: upstream вернул пустой result", 0, null);
            return result;
        }
        catch (UpstreamException ex) when (IsInvalidRequest(ex))
        {
            Serilog.Log.Warning("kinorium: lists/{Special} — myCollection «Неверный запрос» (ulist_id={UlistId}), перерезолв collcache", special, ulistId);

            CacheRemove(CacheKey("kinorium:collcache", fp8));
            long? again = await ResolveFavoritesUlistId(cookie, fp8, userId, special).ConfigureAwait(false);
            if (!again.HasValue || again.Value == ulistId)
                throw new UpstreamException("upstream_error", "Kinorium: коллекция «" + (special == "s_favorites" ? "Любимые сериалы" : "Любимые фильмы") + "» недоступна (upstream: Неверный запрос)", 0, null);

            var json2 = await KinoriumClient.MyCollectionAsync(again.Value, page, perpage, cookie).ConfigureAwait(false);
            var result2 = json2["result"] as JObject;
            if (result2 == null)
                throw new UpstreamException("upstream_error", "myCollection: upstream вернул пустой result", 0, null);
            return result2;
        }
    }

    /// <summary>
    /// «Неверный запрос» upstream (contracts §2.10: special=favorites НЕ принимается,
    /// нужен числовой ulist_id) — признак для ПОВТОРНОГО резолва collcache (plan D8).
    /// Ищем и в message (EnsureJson кладёт текст ошибки upstream), и в Details (тело),
    /// плюс HTTP 400 как косвенный признак невалидного запроса.
    /// </summary>
    static bool IsInvalidRequest(UpstreamException ex)
    {
        if (ex == null)
            return false;

        string text = ((ex.Message ?? "") + " " + (ex.Details ?? "")).ToLowerInvariant();
        return text.Contains("неверный запрос") || ex.HttpStatus == 400;
    }

    #endregion

    #region login rate-limit (in-memory sliding-window, contracts §1.3 login)

    // Счётчик попыток входа: IP → таймстемпы (ms epoch, по возрастанию) последних попыток.
    // Ограничение: LoginRateMax попыток за LoginRateWindowMs на IP. In-memory (per-process):
    // при рестарте контейнера счётчик сбрасывается — для закрытого контура приемлемо.
    const int LoginRateMax = 5;
    const long LoginRateWindowMs = 10 * 60 * 1000L;

    static readonly ConcurrentDictionary<string, LinkedList<long>> LoginAttemptsByIp = new();
    static readonly object LoginRateSync = new();

    /// <summary>
    /// IP клиента для rate-limit входа: ТОЛЬКО <c>HttpContext.Connection.RemoteIpAddress</c>
    /// (W3, ревью 25.12.2026). X-Forwarded-For ИГНОРИРУЕТСЯ: reverse-proxy перед контейнером
    /// НЕТ (порт 0.0.0.0:80->80), поэтому первый элемент XFF подделывается самим клиентом —
    /// доверять ему нельзя, иначе rate-limit 5/10мин обходится и /kinorium/login гоняет
    /// пароль в upstream (риск бана со стороны Кинориума). RemoteIpAddress — то, что
    /// реально видит сервер (IP клиента в LAN-контурах).
    /// </summary>
    string ClientIp()
    {
        try
        {
            return HttpContext?.Connection?.RemoteIpAddress?.ToString() ?? "unknown";
        }
        catch
        {
            return "unknown";
        }
    }

    /// <summary>Sliding-window: true — попытка разрешена (и учтена), false — превышен лимит.</summary>
    static bool LoginRateLimit(string ip)
    {
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        lock (LoginRateSync)
        {
            // очистка при разбухании словаря: удаляем IP без свежих попыток
            if (LoginAttemptsByIp.Count > 1000)
            {
                var dead = LoginAttemptsByIp
                    .Where(kv => kv.Value.Count == 0 || now - kv.Value.Last.Value > LoginRateWindowMs)
                    .Select(kv => kv.Key)
                    .ToList();
                foreach (var k in dead)
                    LoginAttemptsByIp.TryRemove(k, out _);
            }

            var list = LoginAttemptsByIp.GetOrAdd(ip, _ => new LinkedList<long>());

            // вытесняем таймстемпы вне окна
            while (list.First != null && now - list.First.Value > LoginRateWindowMs)
                list.RemoveFirst();

            if (list.Count >= LoginRateMax)
                return false;

            list.AddLast(now);
            return true;
        }
    }

    #endregion

    #region нормализация upstream → контракт

    static SearchItem NormalizeSearchItem(JObject o)
    {
        string mixtype = o.Value<string>("mixtype");

        // персоны и прочий не-видеоконтент отбрасываем (в фикстуре Search есть mixtype=persona с id-строкой)
        if (string.Equals(mixtype, "persona", StringComparison.OrdinalIgnoreCase))
            return null;

        long id = ParseLong(o["id"]) ?? 0;
        if (id <= 0)
            return null;

        bool? isSerial = ParseBool(o["isSerial"]);
        bool is_serial = (mixtype != null && mixtype != "movie") || (isSerial ?? false);

        int? year = ParseInt(o["year"]);
        int? yearSerialB = ParseInt(o["year_serial_b"]);
        int? yearSerialE = ParseInt(o["year_serial_e"]);

        return new SearchItem
        {
            id = id,
            name = o.Value<string>("name"),
            name_orig = o.Value<string>("name_orig"),
            // у сериалов upstream может не давать "year" — берём год начала (контракт: year=2019 у «Видеть»)
            year = year ?? yearSerialB,
            year_serial_b = yearSerialB,
            year_serial_e = yearSerialE,
            is_serial = is_serial,
            mixtype = mixtype,
            runtime = ParseInt(o["runtime"]),
            poster = o.Value<string>("poster"),
            show_status = o["show_status"] is JObject ss ? ss.Value<string>("id") : o["show_status"]?.Value<string>(),
            rating_kr = ParseDecimal(o.SelectToken("ratingData.kr.rating"))
        };
    }

    static JObject NormalizeUserBlock(JToken user)
    {
        if (!(user is JObject obj))
            return null;

        var result = new JObject();
        foreach (var prop in obj.Properties())
        {
            if (!(prop.Value is JObject u))
                continue;

            result[prop.Name] = JToken.FromObject(new KinoriumUserRef
            {
                user_id = ParseLong(u["user_id"]),
                status = u.Value<string>("status"),
                rating = ParseInt(u["rating"]),
                is_now = ParseBool(u["isNow"]) ?? false
            });
        }

        return result.Count > 0 ? result : null;
    }

    static KinoriumMovie NormalizeMovie(JObject r, long fallbackId)
    {
        int? year = ParseInt(r["year"]);
        int? yearSerialB = ParseInt(r["year_serial_b"]);
        int? yearSerialE = ParseInt(r["year_serial_e"]);

        var seasonsToken = r["seasons"];
        int? seasons = seasonsToken?.Type == JTokenType.Integer ? seasonsToken.Value<int>()
            : seasonsToken is JArray seasonsArr ? (int?)seasonsArr.Count
            : null;

        string mixtype = r.Value<string>("mixtype");
        bool? isSerial = ParseBool(r["isSerial"]);

        var m = new KinoriumMovie
        {
            id = ParseLong(r["id"]) ?? fallbackId,
            name = r.Value<string>("name"),
            name_orig = r.Value<string>("name_orig"),
            year = year ?? yearSerialB,
            year_serial_b = yearSerialB,
            year_serial_e = yearSerialE,
            runtime = ParseInt(r["runtime"]),
            runtime_h = ParseInt(r["runtime_h"]),
            poster = r.Value<string>("poster"),
            description = r.Value<string>("description"),
            show_status = r["show_status"] is JObject ss ? ss.Value<string>("id") : r["show_status"]?.Value<string>(),
            genres = NormalizeStringList(r["genre_list"]),
            countries = NormalizeStringList(r["country_list"]),
            seasons = seasons
        };

        // is_serial: явные поля upstream, либо эвристика (сезонов > 1 / год начала отличается от года)
        m.is_serial = (mixtype != null && mixtype != "movie")
            || (isSerial ?? false)
            || ((seasons ?? 0) > 1)
            || (m.year_serial_b != null && year != null && m.year_serial_b != year);

        var ratings = new KinoriumRatings
        {
            kr = NormalizeRating(r.SelectToken("ratings.kr")),
            imdb = NormalizeRating(r.SelectToken("ratings.imdb")),
            kp = NormalizeRating(r.SelectToken("ratings.kp")),
            future = NormalizeRating(r.SelectToken("ratings.future")),
            mc = NormalizeRating(r.SelectToken("ratings.mc"))
        };

        m.ratings = ratings.kr != null || ratings.imdb != null || ratings.kp != null || ratings.future != null || ratings.mc != null
            ? ratings
            : null;

        // пользовательский блок: null, если пуст или запрос разавторизован (contracts §1.3)
        var userToken = r["user"] as JObject;
        var ulist = NormalizeUlist(r["ulist"] as JArray);

        MovieUser user = null;
        if ((userToken != null && userToken.HasValues) || (ulist != null && ulist.Count > 0))
        {
            user = new MovieUser
            {
                status = userToken != null ? userToken.Value<string>("status") : null,
                rating = userToken != null ? ParseInt(userToken["rating"]) : null,
                main_comment = userToken != null ? userToken.Value<string>("mainComment") : null,
                ulist = ulist
            };

            bool empty = string.IsNullOrEmpty(user.status)
                && user.rating == null
                && string.IsNullOrEmpty(user.main_comment)
                && (ulist == null || ulist.Count == 0);
            if (empty)
                user = null;
        }

        m.user = user;
        return m;
    }

    static RatingValue NormalizeRating(JToken t)
    {
        if (!(t is JObject o))
            return null;

        var rating = ParseDecimal(o["rating"]);
        var cnt = ParseInt(o["cnt"]);
        if (rating == null && cnt == null)
            return null;

        return new RatingValue { rating = rating, cnt = cnt };
    }

    static List<string> NormalizeStringList(JToken t)
    {
        if (!(t is JArray arr))
            return null;

        var list = new List<string>();
        foreach (var e in arr)
        {
            if (e.Type == JTokenType.String)
            {
                var s = e.Value<string>();
                if (!string.IsNullOrWhiteSpace(s))
                    list.Add(s);
            }
            else if (e is JObject o)
            {
                // Defensive: жанры/страны могут приходить объектами
                var s = o.Value<string>("title") ?? o.Value<string>("name") ?? o.Value<string>("russian");
                if (!string.IsNullOrWhiteSpace(s))
                    list.Add(s);
            }
        }

        return list.Count > 0 ? list : null;
    }

    static List<UlistRef> NormalizeUlist(JArray arr)
    {
        if (arr == null)
            return null;

        var list = new List<UlistRef>();
        foreach (var e in arr.OfType<JObject>())
        {
            list.Add(new UlistRef
            {
                ulist_id = ParseInt(e["ulist_id"]),
                obj_type = e.Value<string>("obj_type"),
                title = e.Value<string>("title"),
                special = e.Value<string>("special")
            });
        }

        return list.Count > 0 ? list : null;
    }

    /// <summary>
    /// Обогащение movie.user из user-map ответа Search (прод-дефект 25.12.2026:
    /// movieTooltip не содержит per-movie статус/рейтинг → бейдж плагина никогда не появился).
    ///
    /// Правила:
    /// - без cookie запроса (stateless-гейт) обогащение бессмысленно — user-map не приходит;
    /// - поиск по name_orig (оригинал), если элемента с нужным id нет в list — повтор по name (русское);
    /// - элемент list с id == запрошенному найден И в блоке user есть запись по этому id →
    ///   подставляем status/rating/is_now в movie.user; main_comment/ulist НЕ затираем (источник tooltip);
    /// - UpstreamException (timeout/auth_expired/…) и любые прочие сбои НЕ превращаются в ошибку
    ///   ответа: movie отдаётся как есть, обогащение молча пропускается (NFR-1), лог — без секретов;
    /// - результат обогащения попадает в movie-кэш (TTL 6 ч, ключ — с fp8 запроса); отдельный
    ///   кэш для enrich-search НЕ вводится; после записи статуса movie-кэш инвалидируется (W3).
    /// </summary>
    static async Task EnrichUserFromSearch(KinoriumMovie movie, long movieId, string cookie)
    {
        try
        {
            if (string.IsNullOrEmpty(cookie))
                return; // без cookie user-map не придёт — обогащение пропускаем

            JObject json = null;
            var queries = new[] { movie.name_orig, movie.name };
            foreach (var q in queries)
            {
                if (string.IsNullOrWhiteSpace(q))
                    continue;

                try
                {
                    var candidate = await KinoriumClient.SearchAsync(q.Trim(), cookie).ConfigureAwait(false);
                    if (!SearchListHasId(candidate, movieId))
                        continue; // этот вариант поиска не дал нужного id — пробуем следующий
                    json = candidate;
                    break;
                }
                catch (UpstreamException ex)
                {
                    // обогащение некритично: timeout/auth_expired/нет совпадения —
                    // movie вернём без status/rating, БЕЗ 503 (контент валиден)
                    Serilog.Log.Warning("kinorium: enrich user-map не удался (id={MovieId}, code={Code})", movieId, ex.Code);
                }
            }

            if (json == null)
                return;

            var userBlock = json["user"] as JObject;
            if (userBlock == null)
                return;

            // запись user-map по id (ключ — строка; сверяем и по имени, и парсингом)
            JObject entry = null;
            var idStr = movieId.ToString(CultureInfo.InvariantCulture);
            foreach (var prop in userBlock.Properties())
            {
                if (prop.Value is JObject po && (prop.Name == idStr || ParseLong(prop.Name) == movieId))
                {
                    entry = po;
                    break;
                }
            }
            if (entry == null)
                return;

            string status = entry.Value<string>("status");
            int? rating = ParseInt(entry["rating"]);
            bool? isNow = ParseBool(entry["isNow"]);
            if (string.IsNullOrWhiteSpace(status) && rating == null && isNow == null)
                return; // запись пустая — нечего подставлять

            if (movie.user == null)
                movie.user = new MovieUser();

            if (!string.IsNullOrWhiteSpace(status))
                movie.user.status = status.Trim();
            if (rating != null)
                movie.user.rating = rating;
            if (isNow != null)
                movie.user.is_now = isNow;
            // main_comment/ulist не трогаем — источник tooltip (tasks: «не затирая mainComment»)
        }
        catch (Exception ex)
        {
            // любой сбой обогащения не влияет на ответ (NFR-1); в логе — без секретов
            Serilog.Log.Warning(ex, "kinorium: enrich user-map пропущен (id={MovieId})", movieId);
        }
    }

    /// <summary>Есть ли в list ответа Search элемент с данным id (id может прийти строкой).</summary>
    static bool SearchListHasId(JObject json, long movieId)
    {
        if (!(json?["list"] is JArray list))
            return false;

        foreach (var t in list.OfType<JObject>())
        {
            if (ParseLong(t["id"]) == movieId)
                return true;
        }
        return false;
    }

    #endregion

    #region helpers

    static ModuleConf Conf()
    {
        var c = ModInit.conf ?? new ModuleConf();
        if (c.cache == null)
            c.cache = new ModuleConf.CacheConf();
        return c;
    }

    /// <summary>
    /// Деградационный гейт №1 (contracts §1.2): модуль выключен → 503 disabled
    /// (плагин деградирует тихо, без Noty). Авторизация запроса — отдельный
    /// <see cref="AuthGate"/> (stateless, per-request cookie).
    /// </summary>
    static IActionResult DisabledGate()
    {
        var c = ModInit.conf;
        if (c == null || !c.enable)
            return Err(503, "disabled", "Модуль Kinorium выключен");

        return null;
    }

    /// <summary>
    /// Деградационный гейт №2 — stateless-авторизация data-эндпоинтов:
    /// cookie берётся ИЗ ЗАГОЛОВКА X-Kinorium-Auth запроса клиента (значение —
    /// urlencoded JSON, хранится в Lampa.Storage каждого устройства). Нет/пуст
    /// заголовок → false (вызывающий отдаёт 401 auth_required — клиент уходит
    /// в тихий режим БЕЗ Noty: устройство просто не авторизовано).
    /// Значение канонизируется (form-стиль/сырой JSON → URL-encoded JSON) и
    /// нормализуется; В ЛОГ НЕ ПОПАДАЕТ (только fp8 при необходимости).
    /// НЕ static: читает Request (instance-свойство ControllerBase).
    /// </summary>
    bool AuthGate(out string cookie, out string fp8)
    {
        cookie = null;
        fp8 = null;

        try
        {
            string raw = Request.Headers["X-Kinorium-Auth"];   // StringValues → string (implicit)
            if (string.IsNullOrWhiteSpace(raw))
                return false;

            cookie = KinoriumClient.CanonicalizeCookie(raw);
            if (string.IsNullOrWhiteSpace(cookie))
                return false;

            fp8 = KinoriumClient.FingerprintOf(cookie);
            return !string.IsNullOrEmpty(fp8);
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// Ключ кэша с ИЗОЛЯЦИЕЙ ПОЛЬЗОВАТЕЛЕЙ (contracts §1.4): prefix:fp8:part1:part2…
    /// где fp8 = SHA256(cookie)[0:8] авторизации ТЕКУЩЕГО запроса. Без fp8 юзер A
    /// увидел бы user-блок/историю юзера B. Зеркало — чистая функция cacheKey()
    /// в client/kinorium.js (юнит-тест изоляции ключей).
    /// </summary>
    static string CacheKey(string prefix, string fp8, params string[] parts)
    {
        var sb = new StringBuilder(prefix).Append(':').Append(fp8 ?? "");
        foreach (var p in parts)
            sb.Append(':').Append(p ?? "");
        return sb.ToString();
    }

    static bool ValidStatus(string s) => ValidStatuses.Contains(s);

    static IActionResult Err(int status, string code, string message, object details = null)
    {
        var o = new JObject
        {
            ["ok"] = false,
            ["error"] = new JObject
            {
                ["code"] = code,
                ["message"] = message,
                ["details"] = details == null ? null : JToken.FromObject(details)
            }
        };

        return Raw(o.ToString(Formatting.None), status);
    }

    static IActionResult Raw(string json, int status = 200)
        // FR-29 (D22): единая точка formation ответа — CORS-заголовки на ВСЕХ /kinorium/*
        // (contracts §1.7): Err/MapUpstream/все хендлеры идут через Raw → дублирования нет.
        => new CorsJsonResult(json, status);

    /// <summary>
    /// FR-29 (D22): CORS-заголовки режима стороннего клиента (contracts §1.7). Единая точка —
    /// вызывается из <see cref="CorsJsonResult"/> (choke-point Raw) и preflight-хендлера.
    /// Авторизация per-request (заголовок X-Kinorium-Auth = cookie устройства, НЕ cookie-сессия)
    /// → ACAO:* безопасен: чужой сайт без cookie запрос от имени пользователя не выполнит.
    /// </summary>
    static void ApplyCorsHeaders(IHeaderDictionary headers)
    {
        headers["Access-Control-Allow-Origin"] = "*";
        headers["Access-Control-Allow-Headers"] = "X-Kinorium-Auth, Content-Type";
        headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
        headers["Access-Control-Max-Age"] = "86400";
    }

    /// <summary>
    /// FR-29 (D22): JSON-ответ с CORS-заголовками — ContentResult кастомных заголовков не несёт,
    /// поэтому собственная реализация IActionResult (пишет статус/тип/тело сама). Экземпляр
    /// создаётся ТОЛЬКО в <see cref="Raw"/> — единый choke-point всех ответов /kinorium/*.
    /// </summary>
    sealed class CorsJsonResult : IActionResult
    {
        private readonly string _json;
        private readonly int _status;

        public CorsJsonResult(string json, int status)
        {
            _json = json ?? "";
            _status = status;
        }

        public Task ExecuteResultAsync(ActionContext context)
        {
            if (context == null) throw new ArgumentNullException(nameof(context));
            var response = context.HttpContext.Response;
            ApplyCorsHeaders(response.Headers);
            response.StatusCode = _status;
            response.ContentType = "application/json; charset=utf-8";
            byte[] bytes = Encoding.UTF8.GetBytes(_json);
            return response.Body.WriteAsync(bytes, 0, bytes.Length, context.HttpContext.RequestAborted);
        }
    }

    /// <summary>Маппинг UpstreamException → HTTP-код и code по contracts.md §1.2.</summary>
    static IActionResult MapUpstream(UpstreamException ex)
    {
        switch (ex.Code)
        {
            case "auth_expired":
                return Err(503, "auth_expired", "Сессия Кинориума истекла — войдите заново (настройки плагина → Kinorium → Вход в Кинориум)", ex.Details);
            case "timeout":
                return Err(504, "upstream_timeout", "Kinorium не ответил за отведённое время", null);
            case "rate_limited":
                return Err(429, "rate_limited", "Слишком много запросов к Kinorium — повторите позже", null);
            default:
                return Err(502, "upstream_error", "Ошибка Kinorium (upstream)", ex.Details);
        }
    }

    #region кэш (contracts §1.4)

    // ВАЖНО (B1): hybridCache — INSTANCE-свойство BaseController, поэтому CacheGet/CacheSet/
    // CacheCount/CacheRemove НЕ static. CacheIndex (статический словарь expiry-дат) —
    // только для отладочных счётчиков health и вытеснения; сами данные живут в hybridCache.
    // Ограничение роста индекса (M8): при > 5000 записей вытесняем старейшие по expiry.
    const int CacheIndexMax = 5000;

    static void CacheIndexTrim()
    {
        if (CacheIndex.Count <= CacheIndexMax)
            return;

        // вытесняем записи с наименьшим сроком жизни (старейшие), оставляем 80% ёмкости
        var toRemove = CacheIndex.OrderBy(kv => kv.Value)
                                 .Take(CacheIndex.Count - (CacheIndexMax * 4 / 5))
                                 .Select(kv => kv.Key)
                                 .ToList();
        foreach (var k in toRemove)
            CacheIndex.TryRemove(k, out _);
    }

    string CacheGet(string key)
    {
        try
        {
            if (hybridCache.TryGetValue(key, out string value) && !string.IsNullOrEmpty(value))
                return value;
        }
        catch
        {
            // кэш — оптимизация, не данные (NFR-4): при сбое просто идём в upstream
        }

        CacheIndex.TryRemove(key, out _);
        return null;
    }

    void CacheSet(string key, string value, int minutes)
    {
        try
        {
            if (minutes <= 0)
                minutes = 5;

            var exp = DateTimeOffset.UtcNow.AddMinutes(minutes);
            hybridCache.Set(key, value, exp, inmemory: true);
            CacheIndex[key] = exp;
            CacheIndexTrim();
        }
        catch (Exception ex)
        {
            Serilog.Log.Warning(ex, "kinorium: ошибка записи кэша");
        }
    }

    /// <summary>
    /// Инвалидация ключа после записи статуса (W3). У IHybridCache нет Remove —
    /// пишем пустую строку с мгновенно истёкшим сроком: CacheGet считает пустую
    /// строку промахом (string.IsNullOrEmpty) и идёт в upstream.
    /// </summary>
    void CacheRemove(string key)
    {
        try
        {
            hybridCache.Set(key, "", DateTimeOffset.UtcNow, inmemory: true);
            CacheIndex.TryRemove(key, out _);
        }
        catch (Exception ex)
        {
            Serilog.Log.Warning(ex, "kinorium: ошибка инвалидации кэша {Key}", key);
        }
    }

    int CacheCount(string prefix)
    {
        int n = 0;
        var now = DateTimeOffset.UtcNow;
        foreach (var kv in CacheIndex)
        {
            if (kv.Key.StartsWith(prefix, StringComparison.Ordinal) && kv.Value > now)
                n++;
        }
        return n;
    }

    #endregion

    #region фоновая проверка upstream (health)

    /// <summary>
    /// Фоновая проверка живости upstream (GET /handlers/Search/?str=test, TTL 5 мин,
    /// contracts §1.3 health): результат — ok|degraded|timeout|unknown.
    /// Запуск асинхронный, health не блокируется. Search публичен — проба БЕЗ cookie
    /// (stateless: cookie health'у не нужна; трафик минимален, TTL 5 мин).
    /// </summary>
    static void TriggerUpstreamCheck()
    {
        lock (UpstreamSync)
        {
            if ((DateTime.UtcNow - UpstreamCheckedUtc).TotalSeconds < 300)
                return;
            UpstreamCheckedUtc = DateTime.UtcNow;
        }

        _ = Task.Run(async () =>
        {
            try
            {
                await KinoriumClient.SearchAsync("test", null).ConfigureAwait(false);
                UpstreamStatus = "ok";
            }
            catch (UpstreamException ex)
            {
                UpstreamStatus = ex.Code == "timeout" ? "timeout" : "degraded";
            }
            catch
            {
                UpstreamStatus = "degraded";
            }
        });
    }

    #endregion

    #region парсинг/scalars (defensive: upstream отдаёт строками и пропусками)

    static int? ParseInt(JToken t)
    {
        long? v = ParseLong(t);
        return v.HasValue ? (int?)v.Value : null;
    }

    static long? ParseLong(JToken t)
    {
        if (t == null || t.Type == JTokenType.Null)
            return null;

        if (t.Type == JTokenType.Integer)
            return t.Value<long>();

        if (t.Type == JTokenType.Float)
            return (long)t.Value<double>();

        if (t.Type == JTokenType.String)
        {
            var s = t.Value<string>();
            return long.TryParse((s ?? "").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out long v) ? v : null;
        }

        return null;
    }

    static decimal? ParseDecimal(JToken t)
    {
        if (t == null || t.Type == JTokenType.Null)
            return null;

        if (t.Type == JTokenType.Float || t.Type == JTokenType.Integer)
            return t.Value<decimal>();

        if (t.Type == JTokenType.String)
        {
            var s = (t.Value<string>() ?? "").Trim();
            return decimal.TryParse(s, NumberStyles.Float | NumberStyles.AllowThousands, CultureInfo.InvariantCulture, out decimal v) ? v : null;
        }

        return null;
    }

    static bool? ParseBool(JToken t)
    {
        if (t == null || t.Type == JTokenType.Null)
            return null;

        if (t.Type == JTokenType.Boolean)
            return t.Value<bool>();

        if (t.Type == JTokenType.String)
        {
            var s = (t.Value<string>() ?? "").Trim();
            return bool.TryParse(s, out bool b) ? b : null;
        }

        return null;
    }

    #endregion

    #endregion
}