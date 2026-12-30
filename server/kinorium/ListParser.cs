using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net;
using System.Text.RegularExpressions;

namespace Kinorium;

/// <summary>
/// Парсинг result.html СПИСКОВ Кинориума — фича v2.29 «Списки Кинориума в меню Lampa»
/// (contracts.md §2.9–§2.12; решение plan D7: отдельный парсер, НЕ расширение
/// <see cref="HistoryParser"/> — у элементов списков иная обёртка (.item/posterWrap/
/// filmList__*), а HistoryParser инвариантен для /kinorium/history).
///
/// Правила (фича-contracts §2.12, паттерн AttrRx — базовый contracts §2.4):
/// - якорь элемента — див с классом statusWidgetData (поля из data-атрибутов);
/// - name_orig (правка c1b41de): текст .item__name-orig small / filmList__small-text
///   ДО запятой или до года — оригинальное название для точного совпадения TMDB-маппинга;
///   только год («2010») → null;
/// - атрибуты могут содержать пробелы вокруг '=' (data-movieId = "…"), кавычки
///   одинарные/двойные или голое значение (data-isEpisode=false);
/// - HTML-entities декодируются (WebUtility.HtmlDecode);
/// - див без data-movieId (или с нечисловым id ≤ 0) — ПРОПУСКАЕТСЯ, не падает;
/// - ГРАНИЦА ЭЛЕМЕНТА: корень списка — &lt;div class='… item …'&gt; (токен класса ровно
///   `item`). getStatusList: 'item user-status-list status_future';
///   myCollection: '  filmList__item_first item headlines_type- status_future'.
///   class="item__name-orig-wrap"/"item__link-rating" НЕ подходят: токен `item__…` ≠ `item`.
///   Поля берутся ТОЛЬКО внутри своего элемента (statusWidgetData ВЛОЖЕН в .item в обоих
///   разметках — вgetStatusList до заголовка/года, в myCollection после них), поэтому
///   область элемента = [корень_i, корень_{i+1});
/// - див collection_cache (ulist пользователя, §2.11) стоит ПЕРЕД первым элементом и
///   токена `item` не содержит — в элементы не попадает (игнорируется);
/// - на неожиданном HTML — пустой список + Warning в лог (НЕ исключение):
///   деградация вместо падения (NFR-1, contracts §4.1).
///
/// Эталон для проверки — фикстуры L0 (реальные данные, НЕ переписывать):
/// client/test/fixtures/lists_future_fragment.html, lists_done_fragment.html,
/// mycollection_fragment.html.
/// </summary>
public static class ListParser
{
    /// <summary>Диапазон правдоподобных годов (contracts §2.12: 1900–2100).</summary>
    const int YearMin = 1900;
    const int YearMax = 2100;

    // data-атрибут: пробелы вокруг '=' допустимы; кавычки одинарные/двойные или голое значение
    // (копия паттерна HistoryParser.AttrRx — базовый contracts §2.4)
    static readonly Regex AttrRx = new(
        @"data-([A-Za-z]+)\s*=\s*(?:'([^']*)'|""([^""]*)""|([^\s>]+))",
        RegexOptions.Compiled);

    // ЛЮБОЙ атрибут открывающего тега (нужен для src/alt у <img> и title у <a class='poster'>)
    static readonly Regex AnyAttrRx = new(
        @"([A-Za-z-]+)\s*=\s*(?:'([^']*)'|""([^""]*)""|([^\s>]+))",
        RegexOptions.Compiled);

    // корень элемента списка: <div … class='…'> с токеном класса ровно `item`
    static readonly Regex ItemRootRx = new(
        @"<div\b[^>]*?\bclass\s*=\s*(?<q>['""])(?<cls>[^'""]*)\k<q>",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    // токен `item` как отдельное слово класса (не `item__name-orig`, не `filmList__item-content`)
    static readonly Regex ItemTokenRx = new(@"(^|\s)item(\s|$)", RegexOptions.Compiled);

    // якорь элемента: див statusWidgetData (как в HistoryParser, но внутри области элемента)
    static readonly Regex StatusWidgetRx = new(@"<div\b[^>]*?statusWidgetData[^>]*>", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    static readonly Regex ImgRx = new(@"<img\b[^>]*>", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    // .item__name-orig — блок оригинального названия с годом (getStatusList)
    static readonly Regex NameOrigRx = new(
        @"<a\b[^>]*?\bclass\s*=\s*(?<q>['""])[^'""]*item__name-orig[^'""]*\k<q>[^>]*>(?<inner>.*?)</a>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.Compiled);

    // filmList__small-text — оригинальное название/год в разметке myCollection
    static readonly Regex SmallTextRx = new(
        @"<span\b[^>]*?filmList__small-text[^>]*>(?<inner>.*?)</span>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.Compiled);

    // 4-значный год с границами digits (иначе «10933834»/«1793678715» дали бы ложные срабатывания)
    static readonly Regex YearRx = new(@"(?<!\d)(?:19|20)\d{2}(?!\d)", RegexOptions.Compiled);

    // fallback статуса: класс status_* у корня элемента
    static readonly Regex StatusClassRx = new(@"status_(future|done|now|never)\b", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    // <a class='poster'> — источник fallback-имени (атрибут title)
    static readonly Regex PosterAnchorRx = new(
        @"<a\b[^>]*?\bclass\s*=\s*(?<q>['""])[^'""]*poster[^'""]*\k<q>[^>]*>",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    // fallback-имени: <span class="title">…</span> (myCollection) и <i class='movie-title__text'>…</i>
    static readonly Regex SpanTitleRx = new(
        @"<span\b[^>]*?\bclass\s*=\s*['""][^'""]*\btitle\b[^'""]*['""][^>]*>(?<inner>.*?)</span>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.Compiled);

    static readonly Regex MovieTitleRx = new(
        @"<i\b[^>]*?movie-title__text[^>]*>(?<inner>.*?)</i>",
        RegexOptions.IgnoreCase | RegexOptions.Singleline | RegexOptions.Compiled);

    // скрытый див collection_cache — источник ulist_id (contracts §2.11)
    static readonly Regex CollectionCacheRx = new(@"<div\b[^>]*?collection_cache[^>]*>", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    static readonly Regex TagRx = new(@"<[^>]+>", RegexOptions.Compiled);

    /// <summary>
    /// Разбор result.html списков (getStatusList с фильтром — §2.9, myCollection — §2.10)
    /// в <see cref="KinoriumListItem"/>. Битые дивы пропускаются; на неожиданном HTML —
    /// пустой список + Warning (не исключение).
    /// </summary>
    public static List<KinoriumListItem> ParseStatusListItems(string html)
    {
        var result = new List<KinoriumListItem>();
        if (string.IsNullOrWhiteSpace(html))
            return result;

        try
        {
            var roots = new List<Match>();
            foreach (Match m in ItemRootRx.Matches(html))
            {
                if (ItemTokenRx.IsMatch(m.Groups["cls"].Value))
                    roots.Add(m);
            }

            if (roots.Count == 0)
            {
                // неожиданная разметка: пустой список + warning (не исключение) — contracts §1.4/§4.1
                Serilog.Log.Warning("kinorium: ListParser — не найден ни один элемент списка (ожидался <div class='… item …'>), возвращён пустой список");
                return result;
            }

            for (int i = 0; i < roots.Count; i++)
            {
                int start = roots[i].Index;
                int end = i + 1 < roots.Count ? roots[i + 1].Index : html.Length;
                string region = html.Substring(start, end - start);

                var item = ParseItem(region);
                if (item != null)
                    result.Add(item);
            }
        }
        catch (Exception ex)
        {
            // парсер на неожиданном HTML не должен ронять запрос — contracts §4.1 (деградация)
            Serilog.Log.Warning(ex, "kinorium: ListParser получил неожиданный HTML списков, возвращён пустой/частичный список");
        }

        return result;
    }

    /// <summary>
    /// Разбор скрытого дива collection_cache → список коллекций пользователя (§2.11).
    /// data-cache — JSON (возможна HTML-энкодинг-обёртка). Не разобрали → пустой список.
    /// </summary>
    public static List<UlistEntry> ParseCollectionCache(string html)
    {
        var result = new List<UlistEntry>();
        if (string.IsNullOrWhiteSpace(html))
            return result;

        try
        {
            var m = CollectionCacheRx.Match(html);
            if (!m.Success)
                return result;

            string raw = AttrOf(m.Value, "data-cache");
            if (string.IsNullOrWhiteSpace(raw))
                return result;

            // data-cache может прийти HTML-энкодированным (&quot;) — декодируем перед JSON
            var obj = JObject.Parse(WebUtility.HtmlDecode(raw));
            var ulist = obj["ulist"] as JArray;
            if (ulist == null)
                return result;

            foreach (var t in ulist.OfType<JObject>())
            {
                var entry = t.ToObject<UlistEntry>();
                if (entry != null)
                    result.Add(entry);
            }
        }
        catch (Exception ex)
        {
            // не секреты, но и не роняем запрос: favorites деградирует в пустой список (NFR-8)
            Serilog.Log.Warning("kinorium: ListParser.ParseCollectionCache — data-cache не разобран ({Type}), коллекции пустые", ex.GetType().Name);
            return new List<UlistEntry>();
        }

        return result;
    }

    /// <summary>
    /// ulist_id коллекции «Любимые фильмы» (special=='favorites' &amp;&amp; obj_type=='movie').
    /// ИННДИВИДУАЛЬЕН для каждого пользователя — захардкодить нельзя (plan D8);
    /// нет записи → null (вызывающий отдаёт пустой список, NFR-8).
    /// ВНИМАНИЕ: special 'like' («Избранное») ≠ 'favorites' («Любимые фильмы»).
    /// </summary>
    public static long? FindFavoritesUlist(List<UlistEntry> entries)
        => FindUlistBySpecial(entries, "favorites", "movie");

    /// <summary>
    /// FR-27: поиск ulist_id коллекции по special-ключу в collection_cache (§2.11) —
    /// обобщение <see cref="FindFavoritesUlist"/>: 'favorites' («Любимые фильмы»,
    /// special=='favorites' &amp;&amp; obj_type=='movie' — прежний контракт §2.11) и
    /// 's_favorites' («Любимые сериалы»). Для 's_favorites' obj_type записи НЕ проверен
    /// живьём → НЕ фильтруем по нему (берём первую запись с данным special и ulist_id>0);
    /// точное совпадение special (OrdinalIgnoreCase): p_favorites и прочие special-ключи
    /// НЕ задеваем (контракты §2.11/§2.13). Не найдено → null (NFR-8: пустой список, не ошибка).
    /// </summary>
    public static long? FindUlistBySpecial(List<UlistEntry> entries, string special, string objType = null)
    {
        if (entries == null || string.IsNullOrEmpty(special))
            return null;

        foreach (var e in entries)
        {
            if (e == null)
                continue;

            if (!string.Equals(e.special ?? "", special, StringComparison.OrdinalIgnoreCase))
                continue;

            if (objType != null
                && !string.Equals(e.obj_type ?? "", objType, StringComparison.OrdinalIgnoreCase))
                continue;

            if (e.ulist_id.HasValue && e.ulist_id.Value > 0)
                return e.ulist_id;
        }

        return null;
    }

    /* ---------- внутреннее ---------- */

    static KinoriumListItem ParseItem(string region)
    {
        var m = StatusWidgetRx.Match(region);
        if (!m.Success)
            return null;

        var attrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (Match a in AttrRx.Matches(m.Value))
        {
            string val = a.Groups[2].Success ? a.Groups[2].Value
                       : a.Groups[3].Success ? a.Groups[3].Value
                       : a.Groups[4].Value;
            attrs["data-" + a.Groups[1].Value] = WebUtility.HtmlDecode(val ?? "");
        }

        // див без data-movieId или с нечисловым id — пропустить (не падать)
        if (!attrs.TryGetValue("data-movieId", out string movieIdRaw))
            return null;
        if (!long.TryParse((movieIdRaw ?? "").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out long movieId) || movieId <= 0)
            return null;

        return new KinoriumListItem
        {
            movie_id = movieId,
            name = PickName(region, attrs),
            name_orig = PickNameOrig(region),
            poster_url = PickPoster(region),
            status = PickStatus(region, attrs),
            rating = ParseRating(AttrOrNull(attrs, "data-rating")),
            year = PickYear(region),
            is_serial = IsSerial(region, attrs),
            is_episode = ParseBool(AttrOrNull(attrs, "data-isEpisode"))
        };
    }

    /// <summary>Имя: data-movieName → title у &lt;a class='poster'&gt; → span.title/i.movie-title__text.</summary>
    static string PickName(string region, Dictionary<string, string> attrs)
    {
        string v = AttrOrNull(attrs, "data-movieName");
        if (!string.IsNullOrWhiteSpace(v))
            return v.Trim();

        var pa = PosterAnchorRx.Match(region);
        if (pa.Success)
        {
            string t = AttrOf(pa.Value, "title");
            if (!string.IsNullOrWhiteSpace(t))
                return WebUtility.HtmlDecode(t.Trim());
        }

        foreach (var rx in new[] { SpanTitleRx, MovieTitleRx })
        {
            var mm = rx.Match(region);
            if (!mm.Success)
                continue;
            string t = PlainText(mm.Groups["inner"].Value);
            if (!string.IsNullOrWhiteSpace(t))
                return t;
        }

        return null;
    }

    /// <summary>
    /// Постер: ПЕРВЫЙ непустой img src внутри .posterWrap (у элементов done в posterWrap
    /// НЕСКОЛЬКО img — poster1/2/3; contracts §2.12). Если posterWrap не найден —
    /// первый непустой src в области элемента (defensive).
    /// </summary>
    static string PickPoster(string region)
    {
        int from = region.IndexOf("posterWrap", StringComparison.OrdinalIgnoreCase);
        if (from < 0)
            from = 0;

        foreach (Match im in ImgRx.Matches(region, from))
        {
            string src = AttrOf(im.Value, "src");
            if (!string.IsNullOrWhiteSpace(src))
                return WebUtility.HtmlDecode(src.Trim());
        }

        return null;
    }

    /// <summary>Статус: data-status → fallback класс status_* у корня элемента.</summary>
    static string PickStatus(string region, Dictionary<string, string> attrs)
    {
        string s = (AttrOrNull(attrs, "data-status") ?? "").Trim().ToLowerInvariant();
        if (s == "now" || s == "done" || s == "future" || s == "never")
            return s;

        var m = StatusClassRx.Match(region);
        return m.Success ? m.Groups[1].Value.ToLowerInvariant() : null;
    }

    /// <summary>
    /// Год элемента (contracts §2.12, data-model §1.1): источники по приоритету
    /// .item__name-orig → filmList__small-text → alt постера; внутри источника берётся
    /// ПЕРВЫЙ 4-значный год 1900–2100.
    ///
    /// ПОЧЕМУ ПЕРВЫЙ, А НЕ ПОСЛЕДНИЙ: у сериалов Кинориум печатает диапазон годов
    /// («Ozark, 2017 — 2022», фикстура lists_done_fragment.html), а в контрактах и
    /// data-model прямо сказано «у сериалов — НАЧАЛЬНЫЙ год диапазона»; у фильмов год
    /// один, поэтому первый == последний. Первое значение совпадает и с TMDB
    /// first_air_date (правило «год ±1» в скоринге маппинга, plan D10).
    /// </summary>
    static int? PickYear(string region)
    {
        int? y = FirstYear(NameOrigText(region));
        if (y.HasValue)
            return y;

        y = FirstYear(SmallTextText(region));
        if (y.HasValue)
            return y;

        // третий источник — alt у постера (myCollection: alt="Мультфильм «Энканто» (2021)")
        int from = region.IndexOf("posterWrap", StringComparison.OrdinalIgnoreCase);
        if (from >= 0)
        {
            foreach (Match im in ImgRx.Matches(region, from))
            {
                y = FirstYear(AttrOf(im.Value, "alt") ?? "");
                if (y.HasValue)
                    return y;
            }
        }

        return null;
    }

    /// <summary>Текст блока .item__name-orig (getStatusList) или null, если блока нет.</summary>
    static string NameOrigText(string region)
    {
        var m = NameOrigRx.Match(region);
        return m.Success ? PlainText(m.Groups["inner"].Value) : null;
    }

    /// <summary>Текст span filmList__small-text (myCollection) или null, если блока нет.</summary>
    static string SmallTextText(string region)
    {
        var m = SmallTextRx.Match(region);
        return m.Success ? PlainText(m.Groups["inner"].Value) : null;
    }

    /// <summary>
    /// ОРИГИНАЛЬНОЕ (английское) название элемента — contracts §2.12 / data-model §1.1
    /// (правка спеков c1b41de: точное совпадение TMDB-маппинга считается по ОРИГИНАЛЬНОМУ
    /// названию + году, поэтому name_orig нужен в контракте).
    ///
    /// Правило: текст .item__name-orig small (getStatusList) / filmList__small-text
    /// (myCollection) ДО запятой или до года:
    ///   «Dune: Part Three, 2026»              → «Dune: Part Three»
    ///   «MobLand, 2025 — ... (2 сезона)»      → «MobLand»
    ///   «Encanto, 2021»                       → «Encanto»
    ///   «2010» / «2021» (только год)          → null (отечественные работы и т.п.)
    /// HTML-entities декодированы (PlainText). Нет блока / не осталось букв → null.
    /// Зеркало правила в юнит-тесте client/test/lists.test.js (node-раннер C# не запускает).
    /// </summary>
    static string PickNameOrig(string region)
        => NameOrigFromText(NameOrigText(region)) ?? NameOrigFromText(SmallTextText(region));

    /// <summary>Правило «до запятой/года» + отсев чисто цифровых значений («2010» → null).</summary>
    static string NameOrigFromText(string text)
    {
        if (string.IsNullOrWhiteSpace(text))
            return null;

        int cut = text.Length;

        int comma = text.IndexOf(',');
        if (comma >= 0 && comma < cut)
            cut = comma;

        var y = YearRx.Match(text);
        if (y.Success && y.Index < cut)
            cut = y.Index;

        string orig = text.Substring(0, cut).Trim().Trim(' ', ',', '.', '–', '—', '-').Trim();

        // только цифры/пунктуация (напр. «2010») — оригинального названия нет
        if (!Regex.IsMatch(orig, @"[\p{L}]"))
            return null;

        return orig;
    }

    static int? FirstYear(string text)
    {
        if (string.IsNullOrEmpty(text))
            return null;

        foreach (Match m in YearRx.Matches(text))
        {
            if (int.TryParse(m.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out int y) && y >= YearMin && y <= YearMax)
                return y;
        }

        return null;
    }

    /// <summary>Сериал: data-isSerial непустое и ≠ "false" ИЛИ span status-list__serial_text («Сериал»).</summary>
    static bool IsSerial(string region, Dictionary<string, string> attrs)
    {
        string s = (AttrOrNull(attrs, "data-isSerial") ?? "").Trim();
        if (s.Length > 0 && !s.Equals("false", StringComparison.OrdinalIgnoreCase))
            return true;

        return region.Contains("status-list__serial_text", StringComparison.OrdinalIgnoreCase);
    }

    static int? ParseRating(string s)
    {
        s = (s ?? "").Trim();
        if (s.Length == 0)
            return null;

        // оценка пользователя Кинориума — целое 1–10 (data-rating = "10"/"9" в фикстурах)
        return int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out int v) && v >= 1 && v <= 10 ? v : null;
    }

    static bool ParseBool(string s)
        => bool.TryParse((s ?? "").Trim(), out bool b) && b;

    static string AttrOrNull(Dictionary<string, string> attrs, string key)
        => attrs.TryGetValue(key, out string v) && !string.IsNullOrWhiteSpace(v) ? v.Trim() : null;

    /// <summary>Значение любого атрибута открывающего тега (src/alt/title/data-cache).</summary>
    static string AttrOf(string tag, string name)
    {
        if (string.IsNullOrEmpty(tag))
            return null;

        foreach (Match m in AnyAttrRx.Matches(tag))
        {
            if (!string.Equals(m.Groups[1].Value, name, StringComparison.OrdinalIgnoreCase))
                continue;

            string v = m.Groups[2].Success ? m.Groups[2].Value
                     : m.Groups[3].Success ? m.Groups[3].Value
                     : m.Groups[4].Value;
            return v ?? "";
        }

        return null;
    }

    /// <summary>Текст без тегов + HTML-entities + схлопывание пробелов.</summary>
    static string PlainText(string html)
    {
        if (string.IsNullOrEmpty(html))
            return "";

        string text = WebUtility.HtmlDecode(TagRx.Replace(html, " "));
        return Regex.Replace(text, @"\s+", " ").Trim();
    }
}
