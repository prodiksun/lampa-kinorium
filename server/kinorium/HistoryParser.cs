using System;
using System.Collections.Generic;
using System.Globalization;
using System.Net;
using System.Text.RegularExpressions;

namespace Kinorium;

/// <summary>
/// Парсинг result.html ответа /handlers/getStatusList/ (contracts.md §2.4).
///
/// Правила:
/// - дивы с классом statusWidgetData; поля берём из data-атрибутов:
///   data-movieId→movie_id, data-log→log_id, data-timestamp→timestamp,
///   data-status→status, data-rating→rating (пусто → null),
///   data-isEpisode→is_episode, data-movieName→movie_name;
/// - атрибуты могут содержать пробелы вокруг '=' (data-movieId = '…') — учитываем;
/// - значения в одинарных ИЛИ двойных кавычках, либо без кавычек (data-isEpisode=false);
/// - HTML-entities декодируем (WebUtility.HtmlDecode: &quot;, &amp;, &nbsp;, &mdash; и т.п.);
/// - див без data-movieId (или с нечисловым) — пропускаем, не падаем;
/// - на полном мусоре возвращаем пустой список (не исключение).
///
/// Эталон для проверки — фикстура client/test/fixtures/history_fragment.html
/// (реальный ответ: 5 дивов, в т.ч. data-isEpisode=false без кавычек и запись без data-rating).
/// </summary>
public static class HistoryParser
{
    // открывающий тег div (data-атрибуты интересуют только в нём, содержимое не парсим)
    static readonly Regex DivOpenRx = new(@"<div\b[^>]*>", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    // data-атрибут: пробелы вокруг '=' допустимы; кавычки одинарные/двойные или голое значение
    static readonly Regex AttrRx = new(
        @"data-([A-Za-z]+)\s*=\s*(?:'([^']*)'|""([^""]*)""|([^\s>]+))",
        RegexOptions.Compiled);

    public static List<HistoryItem> Parse(string html)
    {
        var result = new List<HistoryItem>();
        if (string.IsNullOrWhiteSpace(html))
            return result;

        try
        {
            foreach (Match div in DivOpenRx.Matches(html))
            {
                string tag = div.Value;
                if (!tag.Contains("statusWidgetData", StringComparison.OrdinalIgnoreCase))
                    continue;

                var attrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (Match a in AttrRx.Matches(tag))
                {
                    string key = "data-" + a.Groups[1].Value;
                    string val = a.Groups[2].Success ? a.Groups[2].Value
                               : a.Groups[3].Success ? a.Groups[3].Value
                               : a.Groups[4].Value;
                    attrs[key] = WebUtility.HtmlDecode(val ?? "");
                }

                // див без data-movieId или с нечисловым id — пропустить (не падать)
                if (!attrs.TryGetValue("data-movieId", out string movieIdRaw))
                    continue;
                if (!long.TryParse((movieIdRaw ?? "").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out long movieId) || movieId <= 0)
                    continue;

                var item = new HistoryItem
                {
                    movie_id = movieId,
                    movie_name = AttrOrNull(attrs, "data-movieName"),
                    status = NormalizeStatus(AttrOrNull(attrs, "data-status")),
                    rating = ParseNullableInt(AttrOrNull(attrs, "data-rating")),
                    timestamp = ParseNullableLong(AttrOrNull(attrs, "data-timestamp")),
                    log_id = ParseNullableLong(AttrOrNull(attrs, "data-log")),
                    is_episode = ParseBool(AttrOrNull(attrs, "data-isEpisode"))
                };

                result.Add(item);
            }
        }
        catch (Exception ex)
        {
            // парсер на неожиданном HTML не должен ронять запрос — contracts.md §7.1
            Serilog.Log.Warning(ex, "kinorium: HistoryParser получил неожиданный HTML, возвращён пустой/частичный список");
        }

        return result;
    }

    static string AttrOrNull(Dictionary<string, string> attrs, string key)
        => attrs.TryGetValue(key, out string v) && !string.IsNullOrWhiteSpace(v) ? v.Trim() : null;

    static string NormalizeStatus(string s)
    {
        if (string.IsNullOrEmpty(s))
            return null;
        s = s.Trim().ToLowerInvariant();
        return s == "now" || s == "done" || s == "future" || s == "never" ? s : null;
    }

    static int? ParseNullableInt(string s)
        => long.TryParse((s ?? "").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out long v) ? (int?)v : null;

    static long? ParseNullableLong(string s)
        => long.TryParse((s ?? "").Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out long v) ? v : null;

    static bool ParseBool(string s)
        => bool.TryParse((s ?? "").Trim(), out bool b) && b;
}