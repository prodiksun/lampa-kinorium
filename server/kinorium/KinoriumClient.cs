using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Shared.Models.Base;
using Shared.Services;
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web;

namespace Kinorium;

/// <summary>
/// Ошибка upstream-вызова. <see cref="Code"/> — машинный код для маппинга
/// в HTTP-ответ прокси (contracts.md §1.2): timeout|auth_expired|rate_limited|upstream_error.
/// Секреты (cookie/ukey/signature) в Code/Message/Details НЕ попадают (NFR-3).
/// </summary>
public class UpstreamException : Exception
{
    public string Code { get; }
    public int HttpStatus { get; }
    public string Details { get; }

    public UpstreamException(string code, string message, int httpStatus = 0, string details = null)
        : base(message)
    {
        Code = code;
        HttpStatus = httpStatus;
        Details = details;
    }
}

/// <summary>
/// HTTP-клиент внутренних handlers Кинориума (contracts.md §2).
///
/// STATELESS-прокси (мультипользовательский режим, 25.12.2026): cookie-авторизация
/// приходит С КАЖДОГО ЗАПРОСА клиента в заголовке X-Kinorium-Auth и пробрасывается
/// в upstream как `Cookie: auth=&lt;value&gt;`; на сервере ничего не хранится
/// (auth.json больше не читается и не пишется). Значение cookie — URL-encoded JSON
/// {"email","user_id","ukey","signature"} (форма браузерной cookie, contracts §2);
/// form-стиль upstream молча игнорирует — нормализация в <see cref="CanonicalizeCookie"/>.
///
/// Заголовки каждого запроса: браузерный User-Agent (из конфига),
/// X-Requested-With: XMLHttpRequest
/// (без последнего часть handlers отвечает {"error":"request_error","code":-1}).
///
/// Вежливость (FR-9): семафор на 1 параллельный запрос + минимальный интервал
/// min_request_interval_ms между upstream-вызовами — ГЛОБАЛЬНЫЕ на все устройства
/// (домашний сервер, кэши гасят majority запросов); ретраи ≤1 только на timeout/5xx.
///
/// Безопасность (NFR-3): в логах — только длина + SHA-256 fingerprint (первые 8 hex)
/// cookie запроса, никогда само значение; пароль входа не логируется вообще.
/// </summary>
public static class KinoriumClient
{
    public const string Version = "1.0.0";

    const string DefaultUserAgent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    static readonly SemaphoreSlim Gate = new(1, 1);
    static DateTime _lastRequestUtc = DateTime.MinValue;

    // «признаки» ПРОТУХШЕЙ СЕССИИ в тексте ошибки upstream (contracts.md §1.2 auth_expired).
    // W2 (ревью 25.12.2026): НАМЕРЕННО УЗКИЙ список явных маркеров сессии/авторизации —
    // общие слова (invalid/forbidden/denied/auth) УБРАНЫ: ложный auth_expired заставил бы
    // плагин СТЕРЕТЬ cookie устройства (массовый «разлогин», напр. на антибот-403).
    // auth_expired ставится только при HTTP 401 или явном маркере сессии в тексте;
    // пустые данные (total:0, user:null) — НЕ auth_expired (нормальная деградация).
    static readonly Regex SessionProblemRx = new(
        @"сесс|unauthorized|authentication required|не авторизован|неавторизован|авторизуйтесь|нужно войти|войдите|требуется вход|требуется авториза|session expired|session has expired|login required",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    // Явные маркеры rate/лимита (для 403 от антибота/троттлера — W2: это НЕ auth_expired)
    static readonly Regex RateLimitRx = new(
        @"rate.?limit|throttl|flood|captcha|слишком много|лимит|превышен",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    #region cookie/fingerprint (stateless: cookie — из заголовка запроса)

    /// <summary>SHA-256(cookie)[0:8] hex — изоляция кэшей по пользователям + сверка «та же ли cookie» (NFR-3).</summary>
    public static string FingerprintOf(string cookie)
    {
        if (string.IsNullOrEmpty(cookie))
            return null;

        using var sha = SHA256.Create();
        var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(cookie));
        var hex = BitConverter.ToString(hash).Replace("-", "");
        return hex.Substring(0, 8).ToLowerInvariant();
    }

    /// <summary>
    /// Объектная форма {email,user_id,ukey,signature} → ТОЧНОЕ значение cookie auth:
    /// URL-encoded компактный JSON (%7B%22email%22%3A%22…%22%7D). Порядок полей — как в
    /// исходном JObject. ВАЖНО (прод-грабли 25.12.2026): НЕ form-стиль («email=…&user_id=…»):
    /// такую строку upstream МОЛЧА игнорирует — отвечает как неавторизованный (пустая
    /// история, user=null, при этом никаких ошибок).
    /// </summary>
    static string SerializeAuthObject(JObject o)
        => WebUtility.UrlEncode(o.ToString(Formatting.None));

    /// <summary>
    /// Канонизация cookie из заголовка X-Kinorium-Auth: urlencoded JSON / сырой JSON /
    /// form-стиль → URL-encoded JSON (форма браузерной cookie). Нераспарсенное значение
    /// возвращается как есть (defensive: upstream сам ответит auth_expired, если не примет).
    /// </summary>
    public static string CanonicalizeCookie(string raw)
        => string.IsNullOrWhiteSpace(raw) ? raw : NormalizeAuthCookie(raw.Trim(), out _);

    #endregion

    #region transport

    class RawResult
    {
        public string Content;
        public int Status;
    }

    public static string BaseUrl()
    {
        var b = ModInit.conf?.base_url;
        if (string.IsNullOrWhiteSpace(b))
            b = "https://ru.kinorium.com";
        return b.TrimEnd('/');
    }

    static int TimeoutSec()
    {
        var t = ModInit.conf?.timeout_sec ?? 0;
        return t > 0 ? t : 5; // дефолт как в ModuleConf: 2 попытки × 5 с ≤ 12 с (NFR-2, M4)
    }

    static List<HeadersModel> BuildHeaders(string cookie)
    {
        var ua = ModInit.conf?.user_agent;
        if (string.IsNullOrWhiteSpace(ua))
            ua = DefaultUserAgent;

        // HeadersModel.Init(params) пропускает пустые значения — cookie запроса нет
        // (публичные handlers / health-проба) → заголовок Cookie просто не уходит.
        return HeadersModel.Init(
            ("User-Agent", ua),
            ("X-Requested-With", "XMLHttpRequest"),
            ("Accept", "application/json, text/javascript, */*; q=0.01"),
            ("Accept-Language", "ru-RU,ru;q=0.9,en-US;q=0.8"),
            ("Referer", BaseUrl() + "/"),
            ("Cookie", string.IsNullOrEmpty(cookie) ? "" : "auth=" + cookie)
        );
    }

    static bool IsTimeoutLike(Exception ex)
        => ex is TaskCanceledException || ex is TimeoutException || ex is OperationCanceledException;

    static string Truncate(string s, int max = 300)
    {
        if (string.IsNullOrEmpty(s))
            return s;
        s = s.Replace("\r", " ").Replace("\n", " ");
        return s.Length <= max ? s : s.Substring(0, max) + "…";
    }

    /// <summary>
    /// Выполнить запрос к upstream через очередь (1 параллельный ГЛОБАЛЬНЫЙ на все
    /// устройства, интервал min_request_interval_ms; кэши прокси гасят majority
    /// запросов — домашний сервер, несколько юзеров). Ретрай ≤1 только на timeout/5xx.
    /// Cookie авторизации — из заголовка X-Kinorium-Auth запроса клиента (stateless);
    /// null/пустая → запрос без Cookie (публичные handlers). Бросает <see cref="UpstreamException"/>.
    /// </summary>
    static async Task<RawResult> CallAsync(string url, Dictionary<string, string> form, string cookie, CancellationToken ct = default)
    {
        var conf = ModInit.conf;
        int interval = conf != null && conf.min_request_interval_ms > 0 ? conf.min_request_interval_ms : 1000;
        int timeout = TimeoutSec();

        // M8 (ревью 25.12.2026): RequestAborted клиента отменяет ОЖИДАНИЕ очереди.
        // WaitAsync ВНЕ try: при отмене до захвата семафора Release не вызываем (over-release).
        // ОГРАНИЧЕНИЕ: сам HTTP-вызов (Http.BaseGet/BasePost Lampac) CancellationToken не
        // поддерживает — уже начатый запрос доканчивается (setStatus идемпотентен, login
        // дожимается и cookie просто выбрасывается вместе с отключившимся клиентом).
        await Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var headers = BuildHeaders(cookie);

            for (int attempt = 0; attempt < 2; attempt++)
            {
                // M5: интервал min_request_interval_ms выдерживается ПЕРЕД КАЖДОЙ попыткой
                // (в т.ч. перед повтором после timeout/5xx), не только перед первой.
                var wait = TimeSpan.FromMilliseconds(interval) - (DateTime.UtcNow - _lastRequestUtc);
                if (wait > TimeSpan.Zero)
                    await Task.Delay(wait, ct).ConfigureAwait(false);
                _lastRequestUtc = DateTime.UtcNow;

                try
                {
                    RawResult res;
                    if (form == null)
                    {
                        var g = await Http.BaseGet(url, timeoutSeconds: timeout, headers: headers, statusCodeOK: false).ConfigureAwait(false);
                        res = new RawResult { Content = g.content, Status = (int)(g.response?.StatusCode ?? 0) };
                    }
                    else
                    {
                        using var content = new FormUrlEncodedContent(form);
                        var p = await Http.BasePost(url, content, timeoutSeconds: timeout, headers: headers, statusCodeOK: false).ConfigureAwait(false);
                        res = new RawResult { Content = p.content, Status = (int)(p.response?.StatusCode ?? 0) };
                    }

                    if (res.Status == 429)
                        throw new UpstreamException("rate_limited", "Kinorium вернул HTTP 429", 429);

                    // W2 (ревью 25.12.2026): 401 — ЯВНО сессия не принята → auth_expired.
                    // 403 — НЕ auth_expired (часто антибот/лимит): явный маркер rate/limit →
                    // rate_limited, иначе upstream_error. Иначе ложный auth_expired стёр бы
                    // cookie устройства у всех юзеров (массовый «разлогин»).
                    if (res.Status == 401)
                        throw new UpstreamException("auth_expired", "Kinorium вернул HTTP 401 — сессия не принята, войдите заново", 401, Truncate(res.Content));

                    if (res.Status == 403)
                    {
                        string body403 = Truncate(res.Content ?? "");
                        if (RateLimitRx.IsMatch(body403))
                            throw new UpstreamException("rate_limited", "Kinorium вернул HTTP 403 (маркер rate/limit в тексте)", 403, body403);
                        throw new UpstreamException("upstream_error", "Kinorium вернул HTTP 403 (запрещено; сессия НЕ считается протухшей)", 403, body403);
                    }

                    if (res.Status >= 500)
                    {
                        if (attempt == 0)
                            continue; // ретрай ≤1 на 5xx
                        throw new UpstreamException("upstream_error", "Kinorium вернул HTTP " + res.Status, res.Status, Truncate(res.Content));
                    }

                    if (res.Status >= 400)
                        throw new UpstreamException("upstream_error", "Kinorium вернул HTTP " + res.Status, res.Status, Truncate(res.Content));

                    if (res.Status == 0 && string.IsNullOrWhiteSpace(res.Content))
                    {
                        // ответ не получен (сеть/timeout на уровне клиента) — ретрай ≤1
                        if (attempt == 0)
                            continue;
                        throw new UpstreamException("timeout", "Kinorium не ответил за " + timeout + " с (2 попытки)", 0, null);
                    }

                    return res;
                }
                catch (UpstreamException)
                {
                    throw;
                }
                catch (Exception ex) when (IsTimeoutLike(ex))
                {
                    // M8: отмена НЕ таймаут — если отключился клиент (RequestAborted),
                    // пробрасываем OCE наверх (ASP.NET Core тихо завершает запрос).
                    if (ct.IsCancellationRequested)
                        throw;
                    if (attempt == 0)
                        continue; // ретрай ≤1 только на timeout
                    throw new UpstreamException("timeout", "Kinorium не ответил за " + timeout + " с (2 попытки)", 0, null);
                }
                catch (Exception ex)
                {
                    throw new UpstreamException("upstream_error", "Ошибка запроса к Kinorium: " + Truncate(ex.Message), 0, null);
                }
            }

            throw new UpstreamException("timeout", "Kinorium не ответил за " + timeout + " с (2 попытки)", 0, null);
        }
        finally
        {
            Gate.Release();
        }
    }

    /// <summary>
    /// Разбор JSON-ответа upstream + определение auth_expired (contracts.md §2.7, W2-ревью):
    /// auth_expired ставится ТОЛЬКО при явном маркере сессии в error-тексте (SessionProblemRx).
    /// HTML вместо JSON → upstream_error (НЕ auth_expired: ложное срабатывание стёрло бы
    /// cookie устройства; HTML может быть любой страницей/антиботом, не только входом).
    /// {"error":"request_error","code":-1} → upstream_error (иная ошибка upstream).
    /// Пустые данные (total:0, user:null) до сюда не доходят — это нормальный 200, не auth_expired.
    /// </summary>
    static JObject EnsureJson(RawResult res)
    {
        return EnsureJsonCore(res, false);
    }

    /// <summary>
    /// FR-26/FR-27: вариант <see cref="EnsureJson"/> для ответов addItemtoCollection/
    /// removeItemfromCollection: code 115/116 — «элемент уже в коллекции» (сайт лишь правит
    /// UI, knrm.min.js функция I — разведано живьём 28.12.2026) — НЕ ошибка: объект
    /// возвращается как есть (Controller превращает в already:true). Прочие правила —
    /// идентичны EnsureJson (W2: auth_expired только по явному маркеру сессии).
    /// </summary>
    static JObject EnsureJsonCollection(RawResult res)
    {
        return EnsureJsonCore(res, true);
    }

    static JObject EnsureJsonCore(RawResult res, bool allowAlready)
    {
        string raw = res.Content;
        if (string.IsNullOrWhiteSpace(raw))
            throw new UpstreamException("upstream_error", "Kinorium вернул пустой ответ", res.Status, null);

        var trimmed = raw.TrimStart();
        if (trimmed.StartsWith("<"))
            throw new UpstreamException("upstream_error", "Kinorium вернул HTML вместо JSON (страница не та/антибот; сессия НЕ считается протухшей)", res.Status, null);

        JObject obj;
        try
        {
            obj = JObject.Parse(raw);
        }
        catch (Exception ex)
        {
            throw new UpstreamException("upstream_error", "Kinorium вернул не-JSON: " + Truncate(ex.Message), res.Status, Truncate(raw));
        }

        // FR-26/FR-27: «уже в коллекции» (115/116) — успех, даже если рядом поле error
        // (форма upstream не гарантирована; код может прийти и без error-поля)
        if (allowAlready && IsAlreadyInCollection(obj))
            return obj;

        var err = obj["error"];
        if (err != null && err.Type != JTokenType.Null)
        {
            string msg = err.Type == JTokenType.String ? err.Value<string>() : err.ToString(Formatting.None);
            // W2: auth_expired только по ЯВНЫМ маркерам сессии (узкий SessionProblemRx)
            if (SessionProblemRx.IsMatch(msg ?? ""))
                throw new UpstreamException("auth_expired", "Kinorium: ошибка сессии — войдите заново", res.Status, Truncate(msg));
            throw new UpstreamException("upstream_error", "Kinorium: " + Truncate(msg ?? "error"), res.Status, Truncate(raw));
        }

        return obj;
    }

    /// <summary>
    /// FR-26/FR-27: код upstream-ответа «элемент уже в коллекции» (115/116)?
    /// code может быть на верхнем уровне ИЛИ внутри result (upstream непоследователен —
    /// смотрим оба; значение — int или строка). Используется Controller'ом для already:true.
    /// </summary>
    public static bool IsAlreadyInCollection(JObject o)
    {
        if (o == null)
            return false;

        return HasAlreadyCode(o) || HasAlreadyCode(o["result"] as JObject);
    }

    static bool HasAlreadyCode(JObject o)
    {
        var t = o == null ? null : o["code"];
        if (t == null || t.Type == JTokenType.Null)
            return false;

        long v;
        if (t.Type == JTokenType.Integer)
            v = t.Value<long>();
        else if (t.Type == JTokenType.String)
        {
            if (!long.TryParse((t.Value<string>() ?? "").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out v))
                return false;
        }
        else
            return false;

        return v == 115L || v == 116L;
    }

    #endregion

    #region handlers (contracts.md §2)

    /// <summary>GET /handlers/Search/?str=&lt;query&gt; (§2.1). Публичный, cookie не обязательна.</summary>
    public static async Task<JObject> SearchAsync(string query, string cookie)
    {
        string url = BaseUrl() + "/handlers/Search/?str=" + Uri.EscapeDataString(query);
        var res = await CallAsync(url, null, cookie).ConfigureAwait(false);
        return EnsureJson(res);
    }

    /// <summary>GET /handlers/movieTooltip/?id=&lt;kinorium_id&gt;&amp;v=5 (§2.2). v=5 — фиксированная версия.</summary>
    public static async Task<JObject> TooltipAsync(long movieId, string cookie)
    {
        string url = BaseUrl() + "/handlers/movieTooltip/?id=" + movieId.ToString(CultureInfo.InvariantCulture) + "&v=5";
        var res = await CallAsync(url, null, cookie).ConfigureAwait(false);
        return EnsureJson(res);
    }

    /// <summary>GET /handlers/getStatusList/?perpage=&amp;page=&amp;type=self (§2.3). История авторизованного пользователя.
    /// M2: параметр status НЕ передаём в upstream (в contracts §2.3 его нет) — фильтрация по
    /// статусу делается локально в Controller.cs на разобранных элементах.</summary>
    public static async Task<JObject> StatusListAsync(int page, int perpage, string cookie)
    {
        var url = BaseUrl() + "/handlers/getStatusList/?perpage=" + perpage.ToString(CultureInfo.InvariantCulture)
            + "&page=" + page.ToString(CultureInfo.InvariantCulture)
            + "&type=self";

        var res = await CallAsync(url, null, cookie).ConfigureAwait(false);
        return EnsureJson(res);
    }

    /// <summary>
    /// GET /handlers/getStatusList/ С ФИЛЬТРОМ по статусу — списки «Буду смотреть» (future)
    /// и «Просмотрено» (done) фичи v2.29 «Списки Кинориума в меню Lampa» (contracts §2.9,
    /// решение plan D6 — ОТДЕЛЬНЫЙ метод: существующий <see cref="StatusListAsync"/>
    /// байт-в-байт инвариантен, регрессия /kinorium/history исключена).
    ///
    /// URL — как у сайта (проверено живьём 28.12.2026):
    ///   getStatusList/?filter%5Bstatus%5D%5B%5D=future&amp;type=self&amp;user_id=&lt;uid&gt;
    ///   &amp;mode=movie&amp;perpage=&lt;n&gt;&amp;order=date&amp;page=&lt;n&gt;&amp;requestMode=onlyList
    /// Скобки filter[status][] энкодированы (%5B/%5D) — как в эталонном запросе сайта.
    /// user_id передаётся ТОЛЬКО если распарсен из cookie (ParseAuthUserId/CanonicalizeCookie);
    /// если не парсится — параметр НЕ передаётся (upstream выводит self из cookie — проверено).
    /// Очередь/интервал/ретраи/таймаут наследуются через <see cref="CallAsync"/> (FR-9).
    ///
    /// FR-20/D14: yearsMin/yearsMax — необязательный фильтр годов (дополнены в конец
    /// сигнатуры — существующие вызовы не затронуты): добавляются к URL как
    /// &amp;years_min=&amp;years_max= ТОЛЬКО если заданы (проверено живьём 28.12.2026:
    /// future 371 → 2020-е 146, 2026 12, 2000-е 67; фильтрация СЕРВЕРНАЯ —
    /// пагинация/total корректны). Валидация 1900–2100 — на стороне Controller.
    ///
    /// FR-21/D15: order — необязательная сортировка (allowlist date|year|-year, валидация
    /// на стороне Controller): заменяет жёсткий '&amp;order=date' в URL. Передаётся ВСЕГДА
    /// явным значением (Controller нормализует пустое → 'date') — стабильнее для кэша и
    /// upstream-дефолтов (проверено живьём 28.12.2026: year = новые первыми, -year = старые).
    /// </summary>
    public static async Task<JObject> StatusListByFilterAsync(string filterStatus, int page, int perpage, long? userId, string cookie, CancellationToken ct = default, int? yearsMin = null, int? yearsMax = null, string order = null)
    {
        string status = string.IsNullOrWhiteSpace(filterStatus) ? "future" : filterStatus.Trim().ToLowerInvariant();
        // FR-21: порядок сортировки — дефолт 'date' (дефолт сайта); валидацию делает Controller
        string orderValue = string.IsNullOrWhiteSpace(order) ? "date" : order.Trim();

        var url = BaseUrl() + "/handlers/getStatusList/?filter%5Bstatus%5D%5B%5D=" + Uri.EscapeDataString(status)
            + "&type=self"
            + (userId.HasValue ? "&user_id=" + userId.Value.ToString(CultureInfo.InvariantCulture) : "")
            + "&mode=movie"
            + "&perpage=" + perpage.ToString(CultureInfo.InvariantCulture)
            + "&order=" + Uri.EscapeDataString(orderValue)
            + "&page=" + page.ToString(CultureInfo.InvariantCulture)
            + "&requestMode=onlyList"
            + (yearsMin.HasValue ? "&years_min=" + yearsMin.Value.ToString(CultureInfo.InvariantCulture) : "")
            + (yearsMax.HasValue ? "&years_max=" + yearsMax.Value.ToString(CultureInfo.InvariantCulture) : "");

        // Лог БЕЗ cookie И БЕЗ user_id (инвариант 1/NFR-3, ревью v2.29 #1): user_id — часть
        // cookie-авторизации, в лог идёт только fingerprint SHA256(cookie)[0:8] ('-' без cookie).
        // FR-20: годы логируются (не секрет) — '<ymin>-<ymax>', пустые → '-'.
        // FR-21: order логируется (не секрет).
        Serilog.Log.Information("kinorium: getStatusList filter={Status} page={Page} perpage={Perpage} years={Years} order={Order} fp={Fingerprint}",
            status, page, perpage,
            (yearsMin.HasValue ? yearsMin.Value.ToString(CultureInfo.InvariantCulture) : "-")
            + "-" + (yearsMax.HasValue ? yearsMax.Value.ToString(CultureInfo.InvariantCulture) : "-"),
            orderValue,
            string.IsNullOrEmpty(cookie) ? "-" : FingerprintOf(cookie));

        var res = await CallAsync(url, null, cookie, ct).ConfigureAwait(false);
        return EnsureJson(res);
    }

    /// <summary>
    /// GET /handlers/myCollection/ — коллекция пользователя «Любимые фильмы»
    /// (фича v2.29, contracts §2.10). Параметр collection_id — ЧИСЛОВОЙ ulist_id из
    /// collection_cache (§2.11, резолв per-user в Controller): `special=favorites`
    /// upstream НЕ принимает («Неверный запрос» — проверено 28.12.2026).
    /// </summary>
    public static async Task<JObject> MyCollectionAsync(long collectionId, int page, int perpage, string cookie, CancellationToken ct = default)
    {
        var url = BaseUrl() + "/handlers/myCollection/?collection_id=" + collectionId.ToString(CultureInfo.InvariantCulture)
            + "&obj_type=movie"
            + "&page=" + page.ToString(CultureInfo.InvariantCulture)
            + "&perpage=" + perpage.ToString(CultureInfo.InvariantCulture);

        Serilog.Log.Information("kinorium: myCollection collection_id={CollectionId} page={Page} perpage={Perpage}",
            collectionId, page, perpage);

        var res = await CallAsync(url, null, cookie, ct).ConfigureAwait(false);
        return EnsureJson(res);
    }

    /// <summary>
    /// POST /handlers/addItemtoCollection/ либо /handlers/removeItemfromCollection/
    /// (FR-26/FR-27: «Любимые фильмы»/«Любимые сериалы»; якорь — knrm.min.js функция I,
    /// разведано живьём 28.12.2026). Form: obj_type (movie|serial), obj_id (kinorium id),
    /// collection_id (числовой ulist_id, §2.11 — special= upstream НЕ принимает),
    /// current_collection_id — пустая строка (сайт шлёт именно так).
    /// Ответ code 115/116 («уже в коллекции») — НЕ ошибка (EnsureJsonCollection);
    /// иные ошибки — как в SetStatus (auth_expired/timeout/rate_limited/upstream_error).
    /// </summary>
    public static async Task<JObject> AddItemToCollectionAsync(long movieId, bool add, string objType, long collectionId, string cookie, CancellationToken ct = default)
    {
        var url = BaseUrl() + (add ? "/handlers/addItemtoCollection/" : "/handlers/removeItemfromCollection/");
        var form = new Dictionary<string, string>
        {
            ["obj_type"] = string.IsNullOrEmpty(objType) ? "movie" : objType,
            ["obj_id"] = movieId.ToString(CultureInfo.InvariantCulture),
            ["collection_id"] = collectionId.ToString(CultureInfo.InvariantCulture),
            ["current_collection_id"] = ""
        };

        // Лог БЕЗ cookie (NFR-3): только нечувствительные поля запроса.
        Serilog.Log.Information("kinorium: {Handler} obj_type={ObjType} obj_id={ObjId} collection_id={CollectionId}",
            add ? "addItemtoCollection" : "removeItemfromCollection", form["obj_type"], movieId, collectionId);

        var res = await CallAsync(url, form, cookie, ct).ConfigureAwait(false);
        return EnsureJsonCollection(res);
    }

    /// <summary>
    /// POST /handlers/listCollection/ (FR-26/FR-27): коллекции КОНКРЕТНОГО объекта и его
    /// членство в них. Form {obj_type, obj_id} → json result: {ulist: [{ulist_id, special, …}],
    /// items: {"&lt;obj_id&gt;": [ulist_ids…]}}. Используется как FALLBACK-резолв ulist_id
    /// («favorites»/«s_favorites») и как проверка членства ДО add (already:true без вызова
    /// addItemtoCollection — поведение сайта, knrm.min.js функция I).
    /// </summary>
    public static async Task<JObject> ListCollectionAsync(string objType, long objId, string cookie, CancellationToken ct = default)
    {
        var url = BaseUrl() + "/handlers/listCollection/";
        var form = new Dictionary<string, string>
        {
            ["obj_type"] = string.IsNullOrEmpty(objType) ? "movie" : objType,
            ["obj_id"] = objId.ToString(CultureInfo.InvariantCulture)
        };

        Serilog.Log.Information("kinorium: listCollection obj_type={ObjType} obj_id={ObjId}", form["obj_type"], objId);

        var res = await CallAsync(url, form, cookie, ct).ConfigureAwait(false);
        return EnsureJson(res);
    }

    /// <summary>
    /// POST /handlers/setStatus/ (§2.5, form-urlencoded).
    /// Прокси сам добавляет isNow="" и group_key=&lt;unix ms&gt;; share/reply_to_log_id не передаёт.
    /// Guard «хотя бы status или rating» валидируется в Controller до вызова.
    /// </summary>
    public static async Task<JObject> SetStatusAsync(long movieId, string status, int? rating, string comment, string cookie, CancellationToken ct = default)
    {
        // «Смотрю» (now) на сайте Кинориума — это флаг isNow, а не значение status.
        // Проверено по JS сайта (knrm.defer.min: `isNow && (user.status = "now")`,
        // `isNow ? "now" : "no_status"`) и живым setStatus с isNow=1 (result.isNow=true).
        // status='now' сайт игнорирует — поэтому для now шлём isNow=1 и пустой status;
        // для done/future/never — как раньше (status=<значение>, isNow="").
        bool isNowStatus = string.Equals(status, "now", StringComparison.OrdinalIgnoreCase);
        var form = new Dictionary<string, string>
        {
            ["movie_id"] = movieId.ToString(CultureInfo.InvariantCulture),
            ["status"] = isNowStatus ? "" : (status ?? ""),
            ["rating"] = rating.HasValue ? rating.Value.ToString(CultureInfo.InvariantCulture) : "",
            ["isNow"] = isNowStatus ? "1" : "",
            ["comment"] = comment ?? "",
            ["group_key"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture)
        };

        // Лог БЕЗ cookie (NFR-3): только нечувствительные поля запроса.
        Serilog.Log.Information("kinorium: setStatus movie_id={MovieId} status={Status} rating={Rating} isNow={IsNow}",
            movieId, status ?? "", rating.HasValue ? rating.Value.ToString() : "", isNowStatus ? "1" : "");

        var res = await CallAsync(BaseUrl() + "/handlers/setStatus/", form, cookie, ct).ConfigureAwait(false);
        return EnsureJson(res);
    }

    /// <summary>
    /// GET /handlers/delStatus/ (§2.6). Параметры — по живому JS сайта
    /// (static-s.kinorium.com/js/min/knrm.defer.min.*.js, функция R(a)):
    /// {movie_id, season, del_type, group_key[, episode_of]}. Для фильма season/episode_of — пустые.
    /// Полное удаление статуса (v2.27) делает ДВА вызова: del_type=status (списочный статус
    /// done/future/never) и del_type=now (булев флаг «Смотрю»/isNow) — они ортогональны
    /// и идемпотентны. Полный query каждого вызова логируется БЕЗ cookie.
    /// </summary>
    public static async Task<JObject> DelStatusAsync(long movieId, string cookie, CancellationToken ct = default)
    {
        // v2.27: полное удаление статуса. На Кинориуме «Смотрю» — булев флаг isNow,
        // а не status='now'. del_type=status снимает список-статус (done/future/never),
        // del_type=now снимает isNow. Измерения ортогональны и идемпотентны
        // (повторный вызов → 200), поэтому делаем оба — «Удалить статус» гасит
        // и статус, и «Смотрю». (del_type=now проверен живьём 28.12.2026.)
        var statusResult = await DelStatusTypeAsync(movieId, "status", cookie, ct).ConfigureAwait(false);
        var nowResult = await DelStatusTypeAsync(movieId, "now", cookie, ct).ConfigureAwait(false);
        return nowResult ?? statusResult;
    }

    static async Task<JObject> DelStatusTypeAsync(long movieId, string delType, string cookie, CancellationToken ct)
    {
        string url = BaseUrl() + "/handlers/delStatus/?movie_id=" + movieId.ToString(CultureInfo.InvariantCulture)
            + "&season=&del_type=" + delType
            + "&group_key=" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture)
            + "&episode_of=";

        Serilog.Log.Information("kinorium: delStatus type={DelType} query {Query}", delType, url);

        var res = await CallAsync(url, null, cookie, ct).ConfigureAwait(false);
        return EnsureJson(res);
    }

    #endregion

    #region login (POST /handlers/authInternal/, contracts.md §2.8)

    /// <summary>
    /// Email → маска для логов: «iv***@example.com» (NFR-3: полный email в лог не пишем).
    /// </summary>
    static string MaskEmail(string email)
    {
        if (string.IsNullOrEmpty(email))
            return "";

        int at = email.IndexOf('@');
        if (at <= 0)
            return "***";

        return email.Substring(0, 1) + "***" + email.Substring(at);
    }

    /// <summary>
    /// Поиск cookie auth в списке заголовков Set-Cookie. Один Set-Cookie = одна cookie
    /// вида «auth=&lt;value&gt;; path=/; …» — value может быть urlencoded JSON (%7B…)
    /// или сырым JSON; attrs после «;» отбрасываются.
    /// </summary>
    static string ExtractAuthCookie(IEnumerable<string> setCookies)
    {
        if (setCookies == null)
            return null;

        // authInternal отдаёт НЕСКОЛЬКО Set-Cookie auth=: сначала delete-cookie
        // (auth=deleted / Max-Age=0 — сброс старой сессии), затем настоящую cookie
        // (urlencoded JSON {email,user_id,ukey,signature}, ~190+ симв).
        // Берём самую длинную НЕ-delete cookie (фикс 25.12.2026: иначе в X-Kinorium-Auth
        // попадала delete-cookie → чтение работает (публичные данные), запись — need_auth).
        string best = null;
        foreach (var sc in setCookies)
        {
            if (string.IsNullOrWhiteSpace(sc))
                continue;

            var m = Regex.Match(sc, @"^\s*auth=([^;]*)", RegexOptions.IgnoreCase);
            if (!m.Success)
                continue;

            string v = m.Groups[1].Value.Trim();
            if (v.Length == 0)
                continue;

            // delete-маркеры: явные значения сброса или Prune (Max-Age=0 / past Expires)
            if (v.Equals("deleted", StringComparison.OrdinalIgnoreCase) ||
                v.Equals("null", StringComparison.OrdinalIgnoreCase) ||
                v == "-" || v == "\"\"")
                continue;
            if (Regex.IsMatch(sc, @"max-age\s*=\s*0", RegexOptions.IgnoreCase))
                continue;

            // правдоподобная настоящая cookie — urlencoded JSON (%7B…) или сырой JSON ({…)
            bool looksReal = v.StartsWith("%7B", StringComparison.Ordinal) || v.StartsWith("{", StringComparison.Ordinal);
            if (looksReal && (best == null || v.Length > best.Length))
                best = v;
        }

        // fallback: если ничего «правдоподобного» — самая длинная непустая не-delete
        if (best == null)
        {
            foreach (var sc in setCookies)
            {
                if (string.IsNullOrWhiteSpace(sc))
                    continue;
                var m = Regex.Match(sc, @"^\s*auth=([^;]*)", RegexOptions.IgnoreCase);
                if (!m.Success)
                    continue;
                string v = m.Groups[1].Value.Trim();
                if (v.Length == 0)
                    continue;
                if (v.Equals("deleted", StringComparison.OrdinalIgnoreCase) ||
                    v.Equals("null", StringComparison.OrdinalIgnoreCase) ||
                    v == "-" || v == "\"\"")
                    continue;
                if (Regex.IsMatch(sc, @"max-age\s*=\s*0", RegexOptions.IgnoreCase))
                    continue;
                if (best == null || v.Length > best.Length)
                    best = v;
            }
        }
        return best;
    }

    /// <summary>
    /// Нормализация значения cookie auth из Set-Cookie в каноническую форму:
    /// URL-encoded JSON {"email","user_id","ukey","signature"} (форма браузерной
    /// cookie — contracts §2). Вход: urlencoded JSON, сырой JSON или form-стиль
    /// «email=…&ukey=…». Нераспарсенное значение возвращается как есть (defensive:
    /// лучше сохранить ровно то, что отдал upstream, чем потерять результат входа).
    /// </summary>
    static string NormalizeAuthCookie(string raw, out JObject parsed)
    {
        parsed = null;
        if (string.IsNullOrEmpty(raw))
            return raw;

        string v = raw.Trim();

        // urlencoded JSON → декодировать → распарсить → канон
        if (v.StartsWith("%7B", StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                string decoded = WebUtility.UrlDecode(v);
                if (decoded.TrimStart().StartsWith("{"))
                {
                    parsed = JObject.Parse(decoded);
                    return SerializeAuthObject(parsed);
                }
            }
            catch
            {
                // не JSON — падаем ниже
            }
        }

        // сырой JSON
        if (v.StartsWith("{"))
        {
            try
            {
                parsed = JObject.Parse(v);
                return SerializeAuthObject(parsed);
            }
            catch
            {
                // не JSON — падаем ниже
            }
        }

        // form-стиль «email=…&user_id=…&ukey=…&signature=…» → в JSON (upstream form-строки игнорирует!)
        if (v.Contains("=") && v.Contains("&") && v.Contains("ukey="))
        {
            try
            {
                var form = new JObject();
                bool valid = true;
                foreach (var pair in v.Split('&'))
                {
                    int eq = pair.IndexOf('=');
                    if (eq <= 0) { valid = false; break; }
                    string k = WebUtility.UrlDecode(pair.Substring(0, eq)).Trim();
                    string val = WebUtility.UrlDecode(pair.Substring(eq + 1));
                    form[k] = val;
                }
                if (valid && form.ContainsKey("ukey"))
                {
                    parsed = form;
                    return SerializeAuthObject(form);
                }
            }
            catch
            {
                // оставляем как есть
            }
        }

        return v;
    }

    /// <summary>user_id из распарсенной cookie (int; upstream может отдать строкой).</summary>
    static long? ParseAuthUserId(JObject parsed)
    {
        if (parsed == null)
            return null;

        var t = parsed["user_id"];
        if (t == null || t.Type == JTokenType.Null)
            return null;

        if (t.Type == JTokenType.Integer)
            return t.Value<long>();

        return long.TryParse((t.Value<string>() ?? "").Trim(), out long v) ? v : null;
    }

    /// <summary>
    /// user_id из cookie-значения запроса (v2.29): нормализация → парсинг → user_id.
    /// Нужен для явной передачи user_id в getStatusList с фильтром (contracts §2.9 —
    /// сайт передаёт его явно). Не распарсилось → null (параметр тогда НЕ передаётся:
    /// upstream выводит self из cookie). В лог/исключение значение cookie НЕ попадает.
    /// </summary>
    public static long? UserIdFromCookie(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            return null;

        try
        {
            NormalizeAuthCookie(raw.Trim(), out JObject parsed);
            return ParseAuthUserId(parsed);
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// Маппинг тела ответа authInternal (без auth-cookie) в (code, message).
    /// code: auth_failed | confirm_email | upstream_error. message — ru, безопасное
    /// (без секретов): текст upstream, если он есть ({"error":…}, result.send_email),
    /// иначе общий. HTML-тела в message не попадают.
    /// </summary>
    static string MapLoginErrorBody(string content, int status, out string code)
    {
        code = "auth_failed";

        string raw = (content ?? "").Trim();

        if (raw.Length > 0 && !raw.StartsWith("<"))
        {
            try
            {
                var obj = JObject.Parse(raw);

                // result.send_email / send_email → требуется подтверждение почты
                var sendEmail = obj.SelectToken("result.send_email") ?? obj["send_email"];
                if (sendEmail != null && sendEmail.Type != JTokenType.Null)
                {
                    bool tv = sendEmail.Type switch
                    {
                        JTokenType.Boolean => sendEmail.Value<bool>(),
                        JTokenType.String => !string.IsNullOrEmpty(sendEmail.Value<string>()),
                        JTokenType.Integer => sendEmail.Value<long>() != 0,
                        _ => true
                    };
                    if (tv)
                    {
                        code = "confirm_email";
                        return "Для входа требуется подтверждение email: подтвердите адрес на сайте Кинориума и повторите";
                    }
                }

                // {"error": "…"} → текст ошибки upstream
                var err = obj["error"];
                if (err != null && err.Type != JTokenType.Null)
                {
                    string msg = err.Type == JTokenType.String ? err.Value<string>() : err.ToString(Formatting.None);
                    msg = Truncate(msg ?? "", 200);

                    if (msg.Contains("подтверд", StringComparison.OrdinalIgnoreCase)
                        || msg.Contains("confirm", StringComparison.OrdinalIgnoreCase)
                        || msg.Contains("verify", StringComparison.OrdinalIgnoreCase))
                    {
                        code = "confirm_email";
                        return msg;
                    }

                    return string.IsNullOrEmpty(msg)
                        ? "Кинориум не принял вход (проверьте email/пароль)"
                        : "Кинориум: " + msg;
                }
            }
            catch
            {
                // не-JSON — общий message ниже
            }
        }

        // HTTP-5xx без внятного тела — это ошибка upstream, не «неверный пароль»
        if (status >= 500)
        {
            code = "upstream_error";
            return "Кинориум вернул HTTP " + status;
        }

        return "Кинориум не принял вход (проверьте email/пароль)";
    }

    /// <summary>
    /// Вход в Кинориум по email/паролю: POST /handlers/authInternal/
    /// (form-urlencoded: email, password, internal=true — форма встроенной .intAuth
    /// формы сайта, разведка по бандлам static-s.kinorium.com, contracts §2.8).
    ///
    /// Отличия от <see cref="CallAsync"/> (осознанные):
    /// - БЕЗ очереди/семфора и БЕЗ ретраев: вход одноразовый (защита — rate-limit
    ///   в Controller + серверный антибот upstream);
    /// - БЕЗ cookie auth в запросе (свежий вход; текущая cookie не должна мешать);
    /// - нужны ЗАГОЛОВКИ ОТВЕТА (Set-Cookie) → HttpClient напрямую
    ///   (AllowAutoRedirect=false: Set-Cookie виден даже на 3xx-ответе);
    /// - при неуспехе бросает UpstreamException (коды auth_failed | confirm_email |
    ///   rate_limited | timeout | upstream_error) — Controller маппит в 401/429/504/502.
    ///
    /// NFR-3: пароль НИКОГДА не логируется (в логах — маскированный email и результат);
    /// cookie — только длина + fingerprint.
    /// </summary>
    public static async Task<LoginResult> LoginAsync(string email, string password, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(email) || email.IndexOf('@') <= 0)
            throw new ArgumentException("email: должен быть адресом с @", nameof(email));
        if (string.IsNullOrEmpty(password))
            throw new ArgumentException("password: не может быть пустым", nameof(password));

        string masked = MaskEmail(email);
        Serilog.Log.Information("kinorium: login attempt email={Email}", masked);

        int timeout = TimeoutSec();
        string url = BaseUrl() + "/handlers/authInternal/";

        List<string> setCookies = new();
        string content;
        int status;

        try
        {
            using var handler = new HttpClientHandler
            {
                AllowAutoRedirect = false,   // Set-Cookie видим и на 3xx
                UseCookies = false,
                AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate
                // M7 (ревью 25.12.2026): БЕЗ игнорирующего ServerCertificateCustomValidationCallback —
                // запрос гонит ПАРОЛЬ, нужна нормальная валидация TLS (у ru.kinorium.com сертификат
                // валидный; игнор = MITM-риск кражи пароля). Отличие от Http.Handler Lampac осознанное.
            };
            using var client = new HttpClient(handler);
            client.Timeout = TimeSpan.FromSeconds(Math.Max(8, timeout) + 5);

            using var req = new HttpRequestMessage(HttpMethod.Post, url);
            var ua = ModInit.conf?.user_agent;
            if (string.IsNullOrWhiteSpace(ua))
                ua = DefaultUserAgent;

            req.Headers.TryAddWithoutValidation("User-Agent", ua);
            req.Headers.TryAddWithoutValidation("X-Requested-With", "XMLHttpRequest");
            req.Headers.TryAddWithoutValidation("Accept", "application/json, text/javascript, */*; q=0.01");
            req.Headers.TryAddWithoutValidation("Accept-Language", "ru-RU,ru;q=0.9,en-US;q=0.8");
            req.Headers.TryAddWithoutValidation("Referer", BaseUrl() + "/");
            // Cookie auth НЕ передаётся — свежий вход
            req.Content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["email"] = email,
                ["password"] = password,
                ["internal"] = "true"
            });

            // M8 (ревью 25.12.2026): linked-cts = таймаут + RequestAborted клиента
            // (отключился клиент — не держим upstream-соедание; вход дожимается upstream'ом,
            // cookie просто не будет никому возвращена)
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
            linked.CancelAfter(TimeSpan.FromSeconds(Math.Max(8, timeout)));
            using var resp = await client.SendAsync(req, HttpCompletionOption.ResponseContentRead, linked.Token).ConfigureAwait(false);

            status = (int)resp.StatusCode;
            content = resp.Content != null ? await resp.Content.ReadAsStringAsync(linked.Token).ConfigureAwait(false) : null;

            if (resp.Headers.TryGetValues("Set-Cookie", out var sc))
                setCookies.AddRange(sc);
        }
        catch (Exception ex) when (IsTimeoutLike(ex))
        {
            // M8: отмена клиента — не таймаут; пробрасываем (ASP.NET Core тихо завершит запрос)
            if (ct.IsCancellationRequested)
                throw;
            Serilog.Log.Warning("kinorium: login timeout email={Email} (timeout={Timeout}s)", masked, timeout);
            throw new UpstreamException("timeout", "Кинориум не ответил за " + timeout + " с", 0, null);
        }
        catch (Exception ex)
        {
            Serilog.Log.Warning("kinorium: login ошибка запроса email={Email}: {Type}", masked, ex.GetType().Name);
            throw new UpstreamException("upstream_error", "Ошибка связи с Кинориумом: " + Truncate(ex.Message), 0, null);
        }

        // 1) успех: в Set-Cookie есть auth= И статус < 500 (M5, ревью 25.12.2026;
        //    контракт §2.8: «любой статус < 500, в т.ч. 3xx» — 5xx с auth-cookie в Set-Cookie
        //    не считаем успехом входа)
        string authRaw = status < 500 ? ExtractAuthCookie(setCookies) : null;
        if (!string.IsNullOrEmpty(authRaw))
        {
            string cookie = NormalizeAuthCookie(authRaw, out JObject parsed);
            var result = new LoginResult
            {
                success = true,
                cookie = cookie,
                email = parsed?.Value<string>("email") ?? email,
                user_id = ParseAuthUserId(parsed),
                fingerprint = FingerprintOf(cookie)
            };

            // в лог — только длина + fingerprint (NFR-3)
            Serilog.Log.Information("kinorium: login OK email={Email} cookie_len={Length} fingerprint={Fingerprint}",
                masked, cookie.Length, result.fingerprint);
            return result;
        }

        // 2) нет auth-cookie: 429 upstream → rate_limited; тело → auth_failed/confirm_email/upstream_error
        if (status == 429)
        {
            Serilog.Log.Warning("kinorium: login rate_limited email={Email}", masked);
            throw new UpstreamException("rate_limited", "Кинориум вернул HTTP 429", 429);
        }

        string message = MapLoginErrorBody(content, status, out string code);
        Serilog.Log.Warning("kinorium: login failed email={Email} status={Status} code={Code}", masked, status, code);
        throw new UpstreamException(code, message, status, null);
    }

    #endregion
}