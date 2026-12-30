# Implementation Plan: Сокращённые настройки Кинориума (FR-34)

**Branch**: `002-settings-trim` | **Date**: 2026-12-29 | **Spec**: [spec.md](spec.md)

## Summary

Два варианта набора параметров компонента `kinorium` (authed/anon) через чистую
`kinoriumSettingsVariant(authed)`; initSettings строит набор по варианту; вход/
выход перерегистрируют компонент (`removeComponent`+`removeParams`, фолбэк —
без remove). Описания-дубли и title-строка удалены; добавлена кнопка «Выйти».

## Technical Context

**Language/Version**: ES5 browser (Lampa 3.4.7 core, SettingsApi с remove*).

**Primary Dependencies**: `L.SettingsApi` (addComponent/addParam/removeComponent/
removeParams), `L.Params.listener` (button-события), `Lampa.Storage`.

**Testing**: node --test client/test/ (варианты + стенд кнопок); live-браузер.

**Constraints**: не ломать значения существующих параметров; пароль values:{} как
сейчас; ES5; ноль prodik-доменов; ядро не менять.

## Constitution Check

- I spec-first — да; II самодостаточность — да; III чистая логика —
  `kinoriumSettingsVariant` чистая, экспортируется; IV test-first — тесты в tasks;
  V деградация — фолбэк без removeComponent; VI ТВ — строк меньше, быстрее рендер.
Нарушений нет.

## Реализация

1. **Чистая функция** (рядом с другими чистыми):
   `kinoriumSettingsVariant(authed)` → массив имён параметров:
   - authed: ['kinorium_enabled','kinorium_show_rating','kinorium_trigger',
     'kinorium_reset_cache','kinorium_login_status','kinorium_logout_button',
     'kinorium_proxy_base']
   - anon: ['kinorium_enabled','kinorium_show_rating','kinorium_trigger',
     'kinorium_reset_cache','kinorium_login_email','kinorium_login_password',
     'kinorium_login_button','kinorium_login_status','kinorium_proxy_base']
   (порядок = порядок строк экрана).
2. **initSettings(variant)**: регистрирует componente + параметры по variant
   (таблица определений параметров остаётся общей, но addParam вызывается только
   для имён из variant). Описания: email/password/button/status — БЕЗ description;
   title-параметр `kinorium_login_title` УДАЛЁН из определений и наборов.
   Новый параметр `kinorium_logout_button` (type button, name «Выйти»).
3. **Перерегистрация**: функция `kinoriumReconfigureSettings()` —
   try { if (L.SettingsApi.removeComponent) L.SettingsApi.removeComponent('kinorium');
   if (L.SettingsApi.removeParams) L.SettingsApi.removeParams('kinorium'); } catch;
   initSettings(variantFromAuth()). Вызывается: (a) после успешного входа
   (doKinoriumLogin success), (b) по кнопке `kinorium_logout_button` (очистить
   kinorium_auth/kinorium_auth_fp + reconfigure), (c) при старте — initSettings
   сразу по variantFromAuth() (вместо безусловного полного набора).
   Фолбэк: если remove* отсутствуют — initSettings по variant без remove
   (дубли addParam не критичны: ядро push-ит; при повторном старте набор удвоится
   — НЕ допустимо: поэтому фолбэк = один раз зарегистрировать anon-набор +
   status/logout по наличию auth через onRender-скрытие нельзя → проще: при
   отсутствии remove* оставить ТЕКУЩИЙ полный набор без сокращений (деградация
   к v2.31), зафиксировать комментарием).
4. **doKinoriumLogin**: после успеха — kinoriumReconfigureSettings() + существующий
   рендер статуса/Noty. Кнопка «Выйти»: в btnListener добавить ветку
   `kinorium_logout_button` → Storage.remove('kinorium_auth')/('_fp') +
   reconfigure + Noty «Kinorium: выход выполнен».
5. **renderLoginStatus**: без изменений по логике (fp/upstream), description
   удалён на уровне регистрации.
6. **Тесты**:
   - lists.test.js: kinoriumSettingsVariant('authed'/'anon') — состав/порядок по
     таблице; authed НЕ содержит email/password/login_button/title; anon содержит;
     logout_button только в authed.
   - plugin.test.js: стенд — после «успешного входа» (stub doKinoriumLogin? нет —
     эмулировать: вызвать reconfigure со stub Lampa.Storage auth) набор
     перерегистрирован: в моке SettingsApi записаны addParam/removeComponent;
     проверка: при authed в моке нет addParam для login_email/password/button;
     кнопка logout шлёт Storage.remove и reconfigure.

## Project Structure

Правки: client/kinorium.js (initSettings/доп. параметры/перерегистрация),
client/test/lists.test.js, client/test/plugin.test.js. server/ не трогается.

## Complexity Tracking

Не требуется.