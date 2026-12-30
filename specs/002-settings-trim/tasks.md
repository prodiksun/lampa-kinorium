---
description: Task list for feature 002-settings-trim (FR-34)
---

# Tasks: Сокращённые настройки Кинориума (FR-34)

**Input**: specs/002-settings-trim/ (spec.md, plan.md)

**Tests**: ТРЕБУЮТСЯ (конституция IV).

## Phase 1: Setup

- [ ] T001 Базовый сьют: `node --test client/test/` — 212 pass зафиксирован

## Phase 2: Foundational

- [ ] T010 [P] Чистая `kinoriumSettingsVariant(authed)` + экспорт в test-объект
- [ ] T011 [P] Тесты варианта в client/test/lists.test.js (состав/порядок оба
      варианта; authed без login-полей/title; logout только в authed)

## Phase 3: User Story 1/2 - Наборы и перерегистрация

**Goal**: authed-набор компактен; anon-набор для входа; вход/выход переключают набор

- [ ] T020 [US1/US2] initSettings принимает variant; таблица определений параметров
      (общая), addParam только по variant; удалить title-параметр и описания-дубли
      (email/password/button/status); добавить `kinorium_logout_button` («Выйти»)
- [ ] T021 [US1/US2] `kinoriumReconfigureSettings()` (removeComponent/removeParams
      с фолбэком + initSettings(variantFromAuth)); вызовы: успешный вход, logout,
      стартовая инициализация по variantFromAuth()
- [ ] T022 [US1/US2] Кнопка «Выйти»: Storage.remove auth/fp + reconfigure + Noty;
      ветка в btnListener
- [ ] T023 [P] [US1/US2] Тесты в plugin.test.js: мок SettingsApi (addParam/
      removeComponent/removeParams-записи) — authed-регистрация без login-полей;
      logout → Storage.remove + removeComponent; фолбэк без remove* (деградация
      к полному набору)

## Phase 4: Polish & Cross-Cutting

- [ ] T030 Прогон: node --check + node --test (212 + новые, 0 fail)
- [ ] T031 Деплой VM + живая проверка: authed-настройки без блока входа,
      «Статус»+«Выйти»; выход → anon-набор; вход → authed; функциональные
      настройки живы (координатор)
- [ ] T032 [P] Доки: README/AGENT/spec FR-34/SMOKE (координатор/docs)
- [ ] T033 Синк GitHub-снимка (координатор)

## Dependencies

T001 → T010/T011 → T020–T023 → T030 → T031–T033. Код — dev-субагент;
коммит/деплой/доки/снимок — координатор.

## Notes

- Пароль: values:{} как сейчас (не показывать введённое).
- prodik-домены в diff не добавлять; UI-строки на русском.