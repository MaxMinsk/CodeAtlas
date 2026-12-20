![Иконка CodeAtlas](desktop/icons/128x128.png)

# CodeAtlas

Читайте C# и Unity-проекты, находите вызовы методов и проводите ревью GitHub PR без переключения рабочей ветки. CodeAtlas строит индекс локально и показывает код выбранного коммита. Незакоммиченные правки остаются за пределами индекса.

**[Скачать для Mac · Apple Silicon](https://github.com/MaxMinsk/CodeAtlas/releases/latest/download/CodeAtlas-macos-arm64.dmg)** · **[Скачать для Windows · x64](https://github.com/MaxMinsk/CodeAtlas/releases/latest/download/CodeAtlas-windows-x64.exe)** · [Все выпуски](https://github.com/MaxMinsk/CodeAtlas/releases)

Для запуска нужен **Git**. Среда .NET уже внутри. Если GitHub показывает 404, войдите в браузере под аккаунтом с доступом к закрытому репозиторию CodeAtlas.

## Первый запуск

1. На Mac перенесите **CodeAtlas** из DMG в **Программы** и запустите оттуда. На Windows запустите EXE. [Проверка установщика и требования ОС](desktop/DISTRIBUTION.md).
2. В **Projects** нажмите **Open folder** и выберите корень Git-репозитория. Чтобы скачать проект, выберите **Clone from GitHub**.
3. В **Branch or ref** укажите ветку, например `origin/develop`. Для Unity включите **Unity project**. Оставьте **Unity references folder** пустым для автоопределения. Без `Library` CodeAtlas построит граф из Git и поищет DLL локально. Недостающие зависимости видны в **Backend statistics → Unity**.
4. Нажмите **Open project**. Файлы можно читать во время индексации. Нажмите на статус вверху, чтобы увидеть прогресс и статистику.

## Навигация и ревью

| Задача | Как открыть |
| --- | --- |
| Переключить проект | ⌘O / Ctrl+O |
| Найти файл или символ | ⌘K / Ctrl+K |
| Искать в файле или по всему индексу | ⌘F / Ctrl+F · для всего проекта добавьте Shift |
| Перейти к объявлению или найти использования | Нажмите на символ → **Go to Declaration** или **Find Usages** |
| Узнать, кто менял строку | Включите **Blame** и нажмите на автора |
| Выбрать [цветовую тему](docs/desktop.md#цветовая-тема) | **Project settings → Appearance** → Indigo, Graphite или Rider |
| Посмотреть зависимости сборок Unity | **Assemblies** после **Commits** или `Alt+6` → [карта сборок](docs/indexing.md#карта-сборок) |
| Сравнить версии файла | **History** рядом с **Blame** или в заголовке файла PR → [**From** и **To**](docs/git.md#история-файла) |
| Искать внутри диффа | ⌘F / Ctrl+F → **Base** или **Head** в PR, **From** или **To** в истории |
| Вернуться от определения к вызову в PR | ⌥← / Alt+← · для перехода вперёд нажмите ⌥→ / Alt+→ |
| Перейти к следующей или предыдущей правке в диффе | F7 / Shift+F7 · [сравнение C#](docs/git.md#сравнение-кода) |
| Узнать тип в C# | Наведите указатель на метод, переменную или `var` в Code или на актуальной стороне диффа PR |
| Посмотреть документацию и схемы | Откройте Markdown-файл → **Preview**. Наведите указатель на ссылку, чтобы увидеть URL или путь от корня репозитория |

Для приватных PR выберите рабочий аккаунт в **Project settings → Git & GitHub**. В **Pull requests** выберите автора из подсказок или введите логин и нажмите **Enter**. Фильтр сохраняет открытый PR. Слитые PR доступны на вкладке **Merged**. Поиск **⌘K / Ctrl+K** в ревью работает по выбранной ревизии. Когда появится **Symbols ready**, переходы работают прямо в диффе по версии PR. Для комментария нажмите **+** у строки, проверьте **Posting as** и нажмите **Publish to GitHub**.

## Обновления и диагностика

Закройте окна проектов. В **Desktop settings → Updates** выберите аккаунт с доступом к CodeAtlas, нажмите **Check for updates** и **Update to … and restart**. Аккаунт для ревью выбирается отдельно. [Если в 0.1.11 заблокирован выбор аккаунта](docs/desktop.md#обновления).

При сбое до выхода из приложения нажмите **Save diagnostics ZIP…** в **Project settings** или **Desktop settings**. Архив сохраняется локально. Начните с `summary.txt`.

## Подробнее

- [Настройки Desktop и диагностика](docs/desktop.md) · [Git, ревью и горячие клавиши](docs/git.md)
- [Unity, сборки и кэш](docs/indexing.md) · [Замеры скорости и проверка связей](PERFORMANCE.md)
- [План улучшений](roadmap.md)
- [Запуск из исходников и демопроект](docs/development.md) · [Сборка Desktop](desktop/DISTRIBUTION.md) · [План сервиса для студии](STUDIO.md)
