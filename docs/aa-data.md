# Данные Artificial Analysis: как парсить

Составлено 2026-12-04 из разбора сессии. Зачем: внешняя оценка качества моделей
(Индекс интеллекта и отдельные замеры) — запасной слой к нашим замерам
(`../plugin/docs/model-guide.md`, `model-ratings.md`, обзор публичных замеров —
`notes/2026-12-03-public-benchmarks.md`). В дампе все 776 моделей сразу:
имя, усилие (effort), Intelligence Index, capability-индексы, цены, скорость.

Скрипт: `../tools/model-quality/aa-extract.mjs` (чистый Node, без зависимостей).
Путь кэшировать нельзя — см. «Свежесть».

## Источник

Публичного API у графиков нет. Данные лежат в зашифрованном блобе:

1. HTML страницы `https://artificialanalysis.ai/models` содержит RSC-payload
   с манифестами вида `\"manifest\":{\"path\":\"/data/<хэш>.txt\",\"key\":\"<64 hex>\"`.
   Манифестов обычно два (ищутся регуляркой по HTML).
2. Блоб = AES-256-GCM: ключ из hex (32 байта), IV = `sha256(ключ)[0:12]`,
   auth-tag — последние 16 байт файла, остальное — шифротекст.
3. Расшифрованное — gzip. Внутри JSON.
4. Манифесты два: один даёт массив данных прайсинга эндпоинтов провайдеров
   (host, workloads), второй — нужный объект `{models:[776]}`. Отличать по
   форме: брать тот, где есть ключ `models`.

Имя файла — хэш содержимого, ключ AES лежит рядом в HTML. Любое обновление
данных → новое имя + новый ключ, поэтому каждый раз парсим страницу заново.

## Свежесть

Набор моделей стабилен; движут живые измерения, которые AA перемеряет по
расписанию (скорость/латентность — каждые ~6 часов, среднее за 5 дней; цены
провайдеров). Блоб перегенерируется несколько раз в день.

- Intelligence Index меняется редко (переигрывание эвалов, новые модели).
- Цены и скорость — часто.
- Для роутинга по качеству достаточно перезапускать скрипт раз в день-два;
  чаще — если важны цены/скорость.

## Скрипт

```bash
node tools/model-quality/aa-extract.mjs <outdir>
```

Пишет два файла:

- `aa-models.json` — сырой дамп (2,5 МБ, ~100 полей на модель);
- `aa-models.csv` — 776 строк по `intelligence_index` (убыв.), колонки:
  slug, model, effort, intelligence_index, progress_index, is_reasoning,
  release_date, deprecated(+deprecated_to), open_weights, license,
  params_b/active_params_b, context_window_k, 6 × cap_* (finance,
  strategy_ops, legal, healthcare, engineering, economics),
  price_in/out/cache_hit ($/M), ii_cost_per_task_$, ii_time_per_task_min.

На графике сайта значения округлены до целого — в CSV точность до 0,1.

## Поля дампа (102, сгруппированы)

Число в скобках — заполненность (из 776). Пусто — у всех.

**Идентификация.** `id`, `slug`, `name`, `shortName`, `suffix` (вариант:
«Xhigh», «Non-reasoning»…), `creator` {slug, name, logo, color, country},
`release` {slug, name, `deprecatedTo`}, `deprecated`, `releaseDate`,
`knowledgeCutoffDate` (167), `isReasoning`, `effort` {slug, label, level},
`isOpenWeights`, `openSourceCategorization`, `licenseName`, `licenseUrl`,
`modelWeightsSourceUrl`, `parameters` (всего, млрд), `inferenceParametersActiveBillions`
(активных у MoE), `sizeClass`, `contextWindowTokens`, модальности
`input/outputModalityText/Image/Speech/Video`, служебные `chartDefaultSelected`,
`chartHighlighted`, `microevalsEnabled`.

**Сводные индексы.** `intelligenceIndex` (165 — только актуальное поколение,
шкала ~0–100), `progressIndex` (741, шкала до ~400), `capabilities` → 6
доменных индексов.

**Отдельные эвалы** (доли 0–1, если не сказано иное).
Знание/рассуждения: `hle`, `hleDiamond`, `gpqa`, `mmmuPro`, `omniscience`
(+`Accuracy`, `HallucinationRate`), `ifbench`. Код: `livecodebench`,
`frontierCode`, `frontierCode20`, `scicode`, `code2videoElo` (Elo). Агенты/
терминал: `terminalBench21/40/41`, `terminalbenchHard`, `terminalBenchScience`,
`tau2`, `tauBanking`, `apexAgents`, `analystAgent`, `automationBenchPartialScore`,
`enterpriseOpsGym`, `itBenchSre`, `critpt`, `critptAgenticHard`. Домены:
`gdpPdfAllPass`, `gdpval` (~1200, Elo-подобный, с интервалом), `mlcrOverall`,
`harveyLab`, `healthbench` (+`Professional`), `vials`, `mkaClimbWsr`,
`frontierphysics`, `lcr`, `aa3dElo`, `briefcaseBreakdown`.

**Цены ($/M токенов).** `price1mInputTokens`, `price1mOutputTokens` (467),
`cacheHitPrice` + `cacheHitDiscountPercent`, `pricePer1k1mpImages`,
`price1mBlended*` (сводные при разных миксах вход/выход), `priceDataSource`.

**Производительность.** `headline` {outputSpeed (ток/с), timeToFirstToken,
timeToFirstAnswerToken}, `multiTurn`, `intelligenceIndexTimePerTask` (мин),
`intelligenceIndexCost` {total, input, nonCacheInput, cacheRead, cacheWrite,
output, reasoning, answer} — стоимость прогона всего II-набора,
`intelligenceIndexCostPerTask`, `canonicalIntelligenceIndexTokenCount`,
`intelligenceIndexOutputTokensPerTask`, `performanceDataSource`.

**Прочее.** `openness` {opennessIndex, modelAvailability, transparency…},
`personalityBench` {scores, indexScores, indexIntervals},
`personalityBenchMeans`, `hosts` (пустой в этом датасете).

## Альтернатива — официальный API

Data API (`https://artificialanalysis.ai/data-api/docs`): REST с базой
`.../api/v2/language/models`, заголовок `x-api-key`. Free tier — 100
запросов/24 ч, отдаёт головные индексы. Блоб выгоднее: все 776 моделей одним
запросом, без регистрации. API пригодится, если понадобятся эндпоинты уровня
провайдеров или история.

## Нюансы

- `intelligenceIndex` заполнен у 165/776: старые и мелкие модели без него.
  Для них — `progressIndex` или отдельные эвалы.
- AA требует атрибуции при публичном показе их данных; для внутреннего
  роутинга не актуально.
- Число моделей и состав эвалов растут (текущая версия индекса v5.0.2,
  9 эвалов) — при следующем парсинге сверять список полей, а не полагаться
  на этот документ.

## Наши модели: выводы (2026-12-04)

Таблицу по нашим моделям и уровням усилия печатает
`node tools/model-quality/aa-query.mjs` (строка AA у модели — поле `aa_slug`
в `plugin/config/models.json`). Обновить цифры: сначала
`node tools/model-quality/aa-extract.mjs tools/model-quality`, затем aa-query.
Индекс — только ориентир, наши замеры (`docs/model-ratings.md`) главнее.

- GPT-6.2 Sol high 54,8 против max 57,3 при вдвое меньшем времени на задачу —
  high по умолчанию оправдан. 6.2 Sol high ≈ 6.1 Sol max (54,7) и выше
  GPT-6 Sol max (44,1).
- GLM-5.4 max 41,7 — ближе к GPT-6 Sol, чем к GLM-5.3 max (31,6).
- Замерено: у GLM-5.3 — low (23,1) и max; у GLM-5.4 и GLM-5.3 Flash — только
  max; у GPT-6 Sol — только max; ultra у Codex нет ни у одной модели.
