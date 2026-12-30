using System.Collections.Generic;
using Newtonsoft.Json;

namespace Kinorium;

// Формы нормализованных ответов прокси — data-model.md §1 и contracts.md §1.
// Имена полей в JSON — snake_case (атрибуты [JsonProperty]).
// Все «число-или-null» поля — nullable: upstream отдаёт строками и пропуски.
// (M9: тип ProxyError удалён как мёртвый — ошибки формируются в Controller.cs
// напрямую JObject'ом, формат contracts §1.2.)

/// <summary>Одна позиция блока рейтингов: rating — float|null, cnt — int|null (data-model §1.2).</summary>
public class RatingValue
{
    [JsonProperty("rating")]
    public decimal? rating { get; set; }

    [JsonProperty("cnt")]
    public int? cnt { get; set; }
}

/// <summary>Блок рейтингов карточки (kr — главный в фиче); отсутствующий блок → null.</summary>
public class KinoriumRatings
{
    [JsonProperty("kr")]
    public RatingValue kr { get; set; }

    [JsonProperty("imdb")]
    public RatingValue imdb { get; set; }

    [JsonProperty("kp")]
    public RatingValue kp { get; set; }

    /// <summary>«Ожидаемый» рейтинг.</summary>
    [JsonProperty("future")]
    public RatingValue future { get; set; }

    /// <summary>Metacritic, 0–100.</summary>
    [JsonProperty("mc")]
    public RatingValue mc { get; set; }
}

/// <summary>Ссылка на пользовательский список (ulist) из movieTooltip.</summary>
public class UlistRef
{
    [JsonProperty("ulist_id")]
    public int? ulist_id { get; set; }

    [JsonProperty("obj_type")]
    public string obj_type { get; set; }

    [JsonProperty("title")]
    public string title { get; set; }

    [JsonProperty("special")]
    public string special { get; set; }
}

/// <summary>Пользовательский блок карточки (только чтение).</summary>
public class MovieUser
{
    /// <summary>now|done|future|never. Источник: обогащение прокси из user-map ответа Search
    /// (upstream movieTooltip per-movie статус/рейтинг НЕ содержит) — contracts §1.3, data-model §1.1.</summary>
    [JsonProperty("status")]
    public string status { get; set; }

    /// <summary>Пользовательская оценка 1–10, независимая от рейтингов сайта. Источник: user-map Search (обогащение).</summary>
    [JsonProperty("rating")]
    public int? rating { get; set; }

    /// <summary>Смотрю сейчас (isNow из user-map Search). null — обогащение не выполнялось/поля нет.</summary>
    [JsonProperty("is_now")]
    public bool? is_now { get; set; }

    /// <summary>Источник: movieTooltip (user.mainComment) — обогащением НЕ затирается.</summary>
    [JsonProperty("main_comment")]
    public string main_comment { get; set; }

    /// <summary>Источник: movieTooltip (ulist) — обогащением НЕ затирается.</summary>
    [JsonProperty("ulist")]
    public List<UlistRef> ulist { get; set; }
}

/// <summary>
/// Элемент результата поиска /handlers/Search/ (плоская форма, contracts.md §1.3 search).
/// Нормализация: год/рейтинг — строками upstream → int/decimal|null;
/// is_serial = (mixtype != "movie" || isSerial); персоны (mixtype=persona) отбрасываются.
/// </summary>
public class SearchItem
{
    [JsonProperty("id")]
    public long id { get; set; }

    [JsonProperty("name")]
    public string name { get; set; }

    [JsonProperty("name_orig")]
    public string name_orig { get; set; }

    /// <summary>Год фильма ИЛИ год начала сериала (year ?? year_serial_b).</summary>
    [JsonProperty("year")]
    public int? year { get; set; }

    [JsonProperty("year_serial_b")]
    public int? year_serial_b { get; set; }

    [JsonProperty("year_serial_e")]
    public int? year_serial_e { get; set; }

    [JsonProperty("is_serial")]
    public bool is_serial { get; set; }

    /// <summary>Как отдал upstream: "movie" | "tv" | … (сохранять для отладки).</summary>
    [JsonProperty("mixtype")]
    public string mixtype { get; set; }

    [JsonProperty("runtime")]
    public int? runtime { get; set; }

    [JsonProperty("poster")]
    public string poster { get; set; }

    /// <summary>id статуса сериала upstream (напр. "Ended"); null у фильмов/если нет.</summary>
    [JsonProperty("show_status")]
    public string show_status { get; set; }

    /// <summary>ratingData.kr.rating → decimal|null.</summary>
    [JsonProperty("rating_kr")]
    public decimal? rating_kr { get; set; }
}

/// <summary>
/// Карточка фильма/сериала из /handlers/movieTooltip/ (contracts.md §1.3 movie).
/// </summary>
public class KinoriumMovie
{
    [JsonProperty("id")]
    public long id { get; set; }

    [JsonProperty("name")]
    public string name { get; set; }

    [JsonProperty("name_orig")]
    public string name_orig { get; set; }

    [JsonProperty("year")]
    public int? year { get; set; }

    [JsonProperty("year_serial_b")]
    public int? year_serial_b { get; set; }

    [JsonProperty("year_serial_e")]
    public int? year_serial_e { get; set; }

    [JsonProperty("is_serial")]
    public bool is_serial { get; set; }

    [JsonProperty("runtime")]
    public int? runtime { get; set; }

    [JsonProperty("runtime_h")]
    public int? runtime_h { get; set; }

    [JsonProperty("poster")]
    public string poster { get; set; }

    [JsonProperty("show_status")]
    public string show_status { get; set; }

    [JsonProperty("genres")]
    public List<string> genres { get; set; }

    [JsonProperty("countries")]
    public List<string> countries { get; set; }

    [JsonProperty("description")]
    public string description { get; set; }

    [JsonProperty("ratings")]
    public KinoriumRatings ratings { get; set; }

    /// <summary>Число сезонов: int как есть, массив → Count, иначе null (contracts §2.2).</summary>
    [JsonProperty("seasons")]
    public int? seasons { get; set; }

    /// <summary>null, если пользовательский блок пуст или запрос разавторизован.</summary>
    [JsonProperty("user")]
    public MovieUser user { get; set; }
}

/// <summary>Пользовательская ссылка из блока user ответа Search (data-model §1.5).</summary>
public class KinoriumUserRef
{
    [JsonProperty("user_id")]
    public long? user_id { get; set; }

    [JsonProperty("status")]
    public string status { get; set; }

    [JsonProperty("rating")]
    public int? rating { get; set; }

    [JsonProperty("is_now")]
    public bool is_now { get; set; }
}

/// <summary>
/// Статус+оценка пользователя на фильме (data-model §1.3).
/// Допустимые status: now (смотрю) | done (просмотрено) | future (буду смотреть) | never (не буду).
/// </summary>
public class StatusRecord
{
    [JsonProperty("movie_id")]
    public long movie_id { get; set; }

    [JsonProperty("status")]
    public string status { get; set; }

    /// <summary>1–10, null — рейтинг не выставлен.</summary>
    [JsonProperty("rating")]
    public int? rating { get; set; }

    /// <summary>Unix, момент фиксации статуса.</summary>
    [JsonProperty("timestamp")]
    public long? timestamp { get; set; }

    /// <summary>id записи лога upstream (для отладки).</summary>
    [JsonProperty("log_id")]
    public long? log_id { get; set; }

    /// <summary>Запись по сериалу или по серии (v1: только false).</summary>
    [JsonProperty("is_episode")]
    public bool is_episode { get; set; }

    [JsonProperty("movie_name")]
    public string movie_name { get; set; }
}

/// <summary>Элемент истории = StatusRecord (data-model §1.4).</summary>
public class HistoryItem : StatusRecord
{
}

/// <summary>
/// Элемент списка Кинориума — GET /kinorium/lists/{list} (фича v2.29 «Списки Кинориума
/// в меню Lampa»; фича-contracts §1.2, data-model §1.1). Разбирает ListParser.cs
/// из result.html ответов getStatusList (с фильтром) и myCollection.
/// </summary>
public class KinoriumListItem
{
    /// <summary>kinorium id (data-movieId), int &gt; 0; див без id парсер пропускает.</summary>
    [JsonProperty("movie_id")]
    public long movie_id { get; set; }

    /// <summary>data-movieName (fallback: title у a.poster); HTML-entities декодированы.</summary>
    [JsonProperty("name")]
    public string name { get; set; }

    /// <summary>
    /// ОРИГИНАЛЬНОЕ (английское) название: текст .item__name-orig small /
    /// filmList__small-text ДО запятой или до года («Dune: Part Three, 2026» →
    /// «Dune: Part Three»); только год («2010») или нет блока → null (отечественные
    /// работы). Используется для точного совпадения TMDB-маппинга (contracts §2.12,
    /// правка c1b41de; plan D10/FR-17).
    /// </summary>
    [JsonProperty("name_orig")]
    public string name_orig { get; set; }

    /// <summary>Первый непустой img src внутри .posterWrap (CDN ru-images-s.kinorium.com, публичный); null — нет.</summary>
    [JsonProperty("poster_url")]
    public string poster_url { get; set; }

    /// <summary>data-status (fallback: класс status_*): future | done (значение upstream).</summary>
    [JsonProperty("status")]
    public string status { get; set; }

    /// <summary>Оценка пользователя 1–10 (data-rating); пусто/вне диапазона → null.</summary>
    [JsonProperty("rating")]
    public int? rating { get; set; }

    /// <summary>
    /// Год (int|null): первый 4-значный год 1900–2100 в .item__name-orig /
    /// filmList__small-text / alt постера; у сериалов — начальный год диапазона
    /// (contracts §2.12, data-model §1.1). Используется в скоринге TMDB-маппинга (plan D10).
    /// </summary>
    [JsonProperty("year")]
    public int? year { get; set; }

    /// <summary>data-isSerial непустое и ≠ "false" ИЛИ span status-list__serial_text («Сериал»).</summary>
    [JsonProperty("is_serial")]
    public bool is_serial { get; set; }

    /// <summary>data-isEpisode == "true" (запись по серии; v2.29 отображается как есть).</summary>
    [JsonProperty("is_episode")]
    public bool is_episode { get; set; }
}

/// <summary>
/// Коллекция пользователя из скрытого дива collection_cache (фича-contracts §2.11,
/// data-model §1.2). source of ulist_id для myCollection («Любимые фильмы»).
/// ВНИМАНИЕ: ulist_id ИННДИВИДУАЛЬНЫ для каждого пользователя — резолвятся per-fp8
/// из его же cookie, захардкодить нельзя (plan D8).
/// </summary>
public class UlistEntry
{
    /// <summary>id коллекции для myCollection (int; per-user).</summary>
    [JsonProperty("ulist_id")]
    public long? ulist_id { get; set; }

    /// <summary>movie | serial | … (v2.29 использует только movie).</summary>
    [JsonProperty("obj_type")]
    public string obj_type { get; set; }

    /// <summary>Название коллекции («Любимые фильмы»).</summary>
    [JsonProperty("title")]
    public string title { get; set; }

    /// <summary>special-ключ: future|like|internet|rewatch|favorites|s_favorites|subscribes|… ('like' ≠ 'favorites').</summary>
    [JsonProperty("special")]
    public string special { get; set; }

    /// <summary>Число записей (upstream; в контракте v2.29 не используется).</summary>
    [JsonProperty("cnt")]
    public int? cnt { get; set; }

    /// <summary>Порядок сортировки (в v2.29 не используется).</summary>
    [JsonProperty("sequence")]
    public int? sequence { get; set; }
}

/// <summary>
/// Успешный результат входа по email/паролю (POST /handlers/authInternal/,
/// contracts.md §2.8; эндпоинт прокси POST /kinorium/login — §1.3).
/// STATELESS: на сервере результат НЕ сохраняется — cookie уходит клиенту
/// (Lampa.Storage устройства) и несётся им в заголовке X-Kinorium-Auth.
/// ВАЖНО (NFR-3): <see cref="Cookie"/> содержит секрет (ukey/signature в составе
/// cookie auth) — в логи НЕ попадает (только длина + fingerprint); пароль
/// одноразовый, в типе отсутствует.
/// </summary>
public class LoginResult
{
    /// <summary>Вход выполнен: в Set-Cookie ответа присутствует cookie auth.</summary>
    [JsonProperty("success")]
    public bool success { get; set; }

    /// <summary>
    /// Каноническое значение cookie auth: URL-encoded JSON
    /// {"email","user_id","ukey","signature"} (форма браузерной cookie — contracts §2).
    /// Возвращается клиенту в ответе POST /kinorium/login (поле auth). НЕ логировать.
    /// </summary>
    [JsonProperty("cookie")]
    public string cookie { get; set; }

    /// <summary>Email аккаунта (из cookie; fallback — введённый). Не секрет, но в ответ API не отдаём.</summary>
    [JsonProperty("email")]
    public string email { get; set; }

    /// <summary>user_id из cookie (int; null если upstream не отдал).</summary>
    [JsonProperty("user_id")]
    public long? user_id { get; set; }

    /// <summary>SHA-256(cookie)[0:8] hex — для health/сверки «та же ли cookie».</summary>
    [JsonProperty("fingerprint")]
    public string fingerprint { get; set; }
}