using Shared;
using Shared.Models.AppConf;
using Shared.Models.Events;
using Shared.Models.Module;
using Shared.Models.Module.Interfaces;
using Shared.Services;
using System.Collections.Generic;
using System.IO;

namespace Kinorium;

/// <summary>
/// Точка загрузки модуля kinorium (паттерн mods/Tracks, mods/DLNA).
/// - конфиг читается через ModuleInvoke.Init("Kinorium", …) и горячо перезагружается
///   по EventListener.UpdateInitFile (правка init.conf без рестарта);
/// - в WAF добавляется limit_map для ^/kinorium/ (защита от клиентского флуда).
///
/// STATELESS (25.12.2026): cookie-авторизация приходит с каждого запроса клиента
/// (заголовок X-Kinorium-Auth); auth.json на сервере больше не читается и не пишется —
/// проверки файла при старте НЕТ (NFR-1: отсутствие авторизации = 401 auth_required
/// на data-эндпоинтах, старт контейнера не ломается никогда).
/// </summary>
public class ModInit : IModuleLoaded
{
    public static string modpath;
    public static ModuleConf conf;

    // limit_map вставляется в CoreInit.conf.WAF один раз (updateConf вешается на
    // каждый EditInitFile — повторная вставка дублировала бы записи).
    static bool limitMapAdded;

    public void Loaded(InitspaceModel initspace)
    {
        modpath = initspace.path;

        updateConf();
        EventListener.UpdateInitFile += updateConf;

        if (!limitMapAdded && conf.limit_map != null)
        {
            limitMapAdded = true;
            // M12: limit_map работает ТОЛЬКО если в base.conf включён WAF
            // (CoreInit.conf.WAF.enable; при WAF.enable=false маршрут-лимит inert).
            // Независимо от WAF модуль сам не троттлит upstream: очередь на 1 параллельный
            // запрос + интервал min_request_interval_ms в KinoriumClient.CallAsync
            // (счётчик интервала в коде модуля; 429 от WAF — дополнительный контур).
            foreach (var m in conf.limit_map)
                CoreInit.conf.WAF.limit_map.Insert(0, m);
        }

        Serilog.Log.Information("kinorium: модуль загружен (stateless, cookie per-request), modpath={ModPath}", modpath);
    }

    public void Dispose()
    {
        EventListener.UpdateInitFile -= updateConf;
    }

    void updateConf()
    {
        conf = ModuleInvoke.Init("Kinorium", new ModuleConf()
        {
            limit_map = new List<WafLimitRootMap>()
            {
                new("^/kinorium/", new WafLimitMap { limit = 30, second = 1 })
            }
        });

        // Дефенсив: ModuleInvoke.Init при сбое парсинга может вернуть исходный объект,
        // но после ручной правки init.conf вложенные блоки могут отсутствовать.
        if (conf == null)
            conf = new ModuleConf();
        if (conf.cache == null)
            conf.cache = new ModuleConf.CacheConf();
        if (conf.limit_map == null)
            conf.limit_map = new List<WafLimitRootMap>();
    }
}