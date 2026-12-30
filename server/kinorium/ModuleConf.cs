using Newtonsoft.Json;
using Shared.Models.Module;

namespace Kinorium;

/// <summary>
/// Конфигурация модуля kinorium. Секция "Kinorium" в config/init.conf (data-model.md §2.2).
/// Секреты в секции запрещены (NFR-3; stateless: сервер cookie НЕ хранит — авторизация
/// per-request в заголовке X-Kinorium-Auth, см. contracts §1.1).
/// Значения по умолчанию — из data-model.md §2.2; init.conf может их переопределить,
/// hot-reload через EventListener.UpdateInitFile (см. ModInit.cs).
/// </summary>
public class ModuleConf : ModuleBaseConf
{
    /// <summary>Runtime-фильтр загрузки модуля (AGENT.md lampac §2, фильтр 4).</summary>
    [JsonProperty("enable")]
    public bool enable { get; set; } = true;

    /// <summary>База upstream: https://ru.kinorium.com (без завершающего слэша).</summary>
    [JsonProperty("base_url")]
    public string base_url { get; set; } = "https://ru.kinorium.com";

    /// <summary>Таймаут одного upstream-вызова, сек (NFR-2). Дефолт 5: две попытки
    /// (ретраи ≤1 на timeout/5xx) × 5 с = 10 с ≤ 12 с суммарного бюджета прокси (NFR-2).</summary>
    [JsonProperty("timeout_sec")]
    public int timeout_sec { get; set; } = 5;

    /// <summary>Минимальный интервал между запросами к upstream, мс (FR-9, очередь в KinoriumClient).</summary>
    [JsonProperty("min_request_interval_ms")]
    public int min_request_interval_ms { get; set; } = 1000;

    /// <summary>Браузерный User-Agent для upstream-запросов (обязателен вместе с X-Requested-With).</summary>
    [JsonProperty("user_agent")]
    public string user_agent { get; set; } = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    /// <summary>TTL кэшей прокси, минуты (contracts.md §1.4, data-model.md §3.4).</summary>
    [JsonProperty("cache")]
    public CacheConf cache { get; set; } = new CacheConf();

    public class CacheConf
    {
        /// <summary>Кэш поиска, минуты (default 1440 = 24 ч).</summary>
        [JsonProperty("search_min")]
        public int search_min { get; set; } = 1440;

        /// <summary>Кэш карточки, минуты (default 360 = 6 ч).</summary>
        [JsonProperty("movie_min")]
        public int movie_min { get; set; } = 360;

        /// <summary>Кэш истории, минуты (default 5).</summary>
        [JsonProperty("history_min")]
        public int history_min { get; set; } = 5;

        /// <summary>
        /// Кэш списков Кинориума (v2.29), минуты (default 10 — plan D11):
        /// ключ kinorium:lists:&lt;fp8&gt;:&lt;list&gt;:&lt;page&gt;:&lt;perpage&gt;.
        /// Опционально: правка init.conf НЕ требуется (дефолт в коде), hot-reload
        /// через EventListener.UpdateInitFile (data-model §2.1).
        /// </summary>
        [JsonProperty("lists_min")]
        public int lists_min { get; set; } = 10;

        /// <summary>
        /// Кэш collection_cache/ulist_id (v2.29), минуты (default 360 = 6 ч — plan D8):
        /// ключ kinorium:collcache:&lt;fp8&gt;. Состав пользовательских коллекций
        /// меняется редко; инвалидация — повторный резолв при «Неверный запрос» myCollection.
        /// </summary>
        [JsonProperty("collcache_min")]
        public int collcache_min { get; set; } = 360;
    }
}