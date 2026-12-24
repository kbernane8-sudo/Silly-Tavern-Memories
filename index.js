import { getCurrentChatId } from '../../../script.js';
import { localforage } from '../../../lib.js';
import { selected_group } from '../../group-chats.js';
const MODULE_NAME = 'SillyTavernMemories';
const DATA_KEY = 'silly_tavern_memories';
const AUTO_KEY = 'silly_tavern_memories_auto';
const memoryStorage = localforage.createInstance({
    name: 'SillyTavern_Memories',
    storeName: 'memories',
});
const DEFAULT_INTERVAL = 20;
const REQUEST_TIMEOUT = 90000;

let panel = null;
let processing = false;
let generationPending = false;
let migrationReady = false;
let migrationChatKey = null;
const migrationPromises = new Map();
function getMemoryChatKey() {
    const chatId = getCurrentChatId();

    if (!chatId) return null;

    return selected_group
        ? `group:${selected_group}:${chatId}`
        : `character:${chatId}`;
}

async function saveStoredMemory(memory) {
    const chatKey = getMemoryChatKey();

    if (!chatKey || !memory?.id || !memory?.text) {
        return false;
    }

    const storageKey = `${chatKey}:${memory.id}`;

    await memoryStorage.setItem(storageKey, memory);

    return true;
}
async function deleteStoredMemory(memoryId) {
    const chatKey = getMemoryChatKey();

    if (!chatKey || !memoryId) return false;

    const storageKey = `${chatKey}:${memoryId}`;

    await memoryStorage.removeItem(storageKey);

    return true;
}

async function getStoredMemories(chatKey) {
    if (!chatKey) return [];

    const prefix = `${chatKey}:`;
    const migrationKey = `${chatKey}:__migration_complete__`;
    const memories = [];

    await memoryStorage.iterate((memory, key) => {
        if (
            key === migrationKey ||
            !key.startsWith(prefix) ||
            !memory?.id ||
            typeof memory.text !== 'string'
        ) {
            return;
        }

        memories.push(memory);
    });

    return memories.sort((a, b) => {
        return new Date(a.date || 0) - new Date(b.date || 0);
    });
}

function getChatData() {
    const context = SillyTavern.getContext();

    if (!context.chatMetadata || !context.chat) return null;

    if (!Array.isArray(context.chatMetadata[DATA_KEY])) {
        context.chatMetadata[DATA_KEY] = [];
    }

    if (!context.chatMetadata[AUTO_KEY]) {
        context.chatMetadata[AUTO_KEY] = {
            enabled: true,
            interval: DEFAULT_INTERVAL,
            processedThrough: 0,
            initialScanComplete: false,
        };
    }

    const settings = context.chatMetadata[AUTO_KEY];

    if (typeof settings.enabled !== 'boolean') settings.enabled = true;
    if (!Number.isFinite(settings.interval)) settings.interval = DEFAULT_INTERVAL;
    if (!Number.isFinite(settings.processedThrough)) settings.processedThrough = 0;

    return {
        context,
        memories: context.chatMetadata[DATA_KEY],
        settings,
        chat: context.chat,
    };
}
async function migrateMemoriesToStorage(data, chatKey) {
    if (!data || !chatKey) return false;

    const migrationKey = `${chatKey}:__migration_complete__`;

    const migration = await memoryStorage.getItem(migrationKey);

    if (migration?.completed) {
        return true;
    }

    const legacyMemories = [...data.memories];
    let savedCount = 0;

    for (const memory of legacyMemories) {
        if (
            !memory?.id ||
            typeof memory.text !== 'string' ||
            !memory.text.trim()
        ) {
            throw new Error('Invalid memory during migration.');
        }

        const storageKey = `${chatKey}:${memory.id}`;

        await memoryStorage.setItem(storageKey, memory);

        const saved = await memoryStorage.getItem(storageKey);

        if (
            !saved ||
            saved.id !== memory.id ||
            saved.text !== memory.text
        ) {
            throw new Error(
                `Memory verification failed: ${memory.id}`
            );
        }

        savedCount++;
    }

    await memoryStorage.setItem(migrationKey, {
        completed: true,
        count: savedCount,
        migratedAt: new Date().toISOString(),
    });

    return true;
}
async function ensureMemoriesMigrated() {
    const data = getChatData();
    const chatKey = getMemoryChatKey();

    if (!data || !chatKey) return false;

    if (migrationPromises.has(chatKey)) {
        return await migrationPromises.get(chatKey);
    }

    const migrationPromise = (async () => {
        const success = await migrateMemoriesToStorage(data, chatKey);
        const latest = getChatData();

        if (
            getMemoryChatKey() !== chatKey ||
            !latest ||
            latest.chat !== data.chat
        ) {
            return false;
        }

        migrationReady = success;
        migrationChatKey = chatKey;

        return success;
    })();

    migrationPromises.set(chatKey, migrationPromise);

    try {
        return await migrationPromise;
    } finally {
        if (migrationPromises.get(chatKey) === migrationPromise) {
            migrationPromises.delete(chatKey);
        }
    }
}
async function saveMemories() {
    const data = getChatData();
    if (!data) return false;

    await data.context.saveMetadata();
    return true;
}

function showStatus(message) {
    const element = panel?.querySelector('#stm-status');
    if (element) element.textContent = message;
}

function createPanel() {
    if (panel) return;

    const container =
        document.querySelector('#extensions_settings2') ||
        document.querySelector('#extensions_settings');

    if (!container) {
        console.warn(`[${MODULE_NAME}] Settings panel not found.`);
        return;
    }

    panel = document.createElement('div');
    panel.id = 'stm-memory-panel';
    panel.className = 'extension_container';

    panel.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>SillyTavern Memories 💙</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>

            <div class="inline-drawer-content">
                <p class="stm-description">
                    Долговременная память текущего чата.
                </p>

                <div class="stm-setting">
                    <label>
                        <input type="checkbox" id="stm-auto-enabled" checked>
                        <b>Auto Memories</b>
                    </label>
                    <small>Автоматически анализировать историю чата.</small>
                </div>

                <div class="stm-setting">
                    <label for="stm-interval">
                        <b>Memory Interval</b>
                    </label>
                    <input
                        type="number"
                        id="stm-interval"
                        min="1"
                        max="200"
                        value="20"
                    >
                    <small>Количество новых сообщений до анализа.</small>
                </div>

                <hr>

                <textarea
                    id="stm-new-memory"
                    rows="4"
                    placeholder="Запиши важное событие, факт или воспоминание..."
                ></textarea>

                <div class="stm-buttons">
                    <button id="stm-add-memory" class="menu_button">
                        Добавить воспоминание
                    </button>

                    <button id="stm-test-ai" class="menu_button">
                        Проверить анализ ИИ
                    </button>
                </div>

                <div id="stm-ai-result" class="stm-memory-card">
                    Здесь появится результат анализа.
                </div>

                <div id="stm-status" class="stm-status">
                    Ожидание...
                </div>

                <hr>

                <b>Сохранённые воспоминания</b>
                <div id="stm-memory-list"></div>
            </div>
        </div>
    `;

    container.appendChild(panel);

    panel.querySelector('#stm-test-ai')
        .addEventListener('click', () => processQueue(true));

    panel.querySelector('#stm-add-memory')
        .addEventListener('click', addMemory);

    panel.querySelector('#stm-auto-enabled')
        .addEventListener('change', updateSettings);

    panel.querySelector('#stm-interval')
        .addEventListener('change', updateSettings);

    refreshPanel();
}

async function updateSettings() {
    const data = getChatData();
    if (!data) return;

    data.settings.enabled =
        panel.querySelector('#stm-auto-enabled').checked;

    const interval = Number(
        panel.querySelector('#stm-interval').value
    );

    data.settings.interval = Math.min(
        200,
        Math.max(1, Number.isFinite(interval) ? interval : DEFAULT_INTERVAL)
    );

    panel.querySelector('#stm-interval').value =
        data.settings.interval;

    try {
        await saveMemories();
        showStatus('Настройки сохранены. 💙');

        if (data.settings.enabled) {
            processQueue(false);
        }
    } catch (error) {
        console.error(`[${MODULE_NAME}] Settings save failed:`, error);
        showStatus('Не удалось сохранить настройки.');
    }
}

async function renderMemories() {
    const list = panel?.querySelector('#stm-memory-list');
    if (!list) return;

    list.replaceChildren();

    const data = getChatData();
    const chatKey = getMemoryChatKey();

    if (!data || !chatKey) return;

    try {
        const migrated = await ensureMemoriesMigrated();

        if (!migrated || getMemoryChatKey() !== chatKey) {
            return;
        }

        const memories = await getStoredMemories(chatKey);

        if (getMemoryChatKey() !== chatKey) return;

        if (memories.length === 0) {
            const empty = document.createElement('p');
            empty.textContent = 'Пока воспоминаний нет.';
            list.appendChild(empty);
            return;
        }

        memories.forEach((memory) => {
            const card = document.createElement('div');
            card.className = 'stm-memory-card';

            const text = document.createElement('p');
            text.textContent = memory.text;

            const date = document.createElement('small');
            date.textContent = memory.date
                ? new Date(memory.date).toLocaleString()
                : '';

            const remove = document.createElement('button');
            remove.className = 'menu_button';
            remove.textContent = 'Удалить';

            remove.addEventListener('click', () => {
                deleteMemory(memory.id);
            });

            card.append(text, date, remove);
            list.appendChild(card);
        });
    } catch (error) {
        console.error(`[${MODULE_NAME}] Memory loading failed:`, error);
        showStatus('Не удалось загрузить воспоминания.');
    }
}

function refreshPanel() {
    if (!panel) return;

    const data = getChatData();

    if (!data) {
        showStatus('Открой чат, чтобы работать с памятью.');
        return;
    }

    panel.querySelector('#stm-auto-enabled').checked =
        data.settings.enabled;

    panel.querySelector('#stm-interval').value =
        data.settings.interval;

    renderMemories();
    showStatus(`Воспоминаний: ${data.memories.length}`);
}


async function addMemory() {
    const input = panel?.querySelector('#stm-new-memory');
    const text = input?.value.trim();

    if (!text) {
        showStatus('Сначала напиши воспоминание.');
        return;
    }

    const chatKey = getMemoryChatKey();

    if (!chatKey) {
        showStatus('Сначала открой чат.');
        return;
    }

    try {
        const migrated = await ensureMemoriesMigrated();

        if (!migrated || getMemoryChatKey() !== chatKey) {
            showStatus('Не удалось подготовить хранилище.');
            return;
        }

        const memory = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            text,
            date: new Date().toISOString(),
        };

        const storageKey = `${chatKey}:${memory.id}`;

        await memoryStorage.setItem(storageKey, memory);

        const saved = await memoryStorage.getItem(storageKey);

        if (!saved || saved.id !== memory.id) {
            throw new Error('Memory save verification failed.');
        }

        if (getMemoryChatKey() !== chatKey) return;

        input.value = '';
        await renderMemories();
        showStatus('Воспоминание сохранено! 💙');
    } catch (error) {
        console.error(`[${MODULE_NAME}] Save failed:`, error);
        showStatus('Ошибка сохранения.');
    }
}

async function deleteMemory(memoryId) {
    const chatKey = getMemoryChatKey();

    if (!chatKey || !memoryId) return;

    if (!confirm('Удалить это воспоминание?')) return;

    try {
        const migrated = await ensureMemoriesMigrated();

        if (!migrated || getMemoryChatKey() !== chatKey) {
            showStatus('Не удалось подготовить хранилище.');
            return;
        }

        const storageKey = `${chatKey}:${memoryId}`;

        await memoryStorage.removeItem(storageKey);

        if (getMemoryChatKey() !== chatKey) return;

        await renderMemories();
        showStatus('Воспоминание удалено.');
    } catch (error) {
        console.error(`[${MODULE_NAME}] Delete failed:`, error);
        showStatus('Не удалось удалить воспоминание.');
    }
}
function formatMessages(messages) {
    return messages.map((message) => {
        const role = message.is_user ? 'Пользователь' : 'Персонаж';
        const name = message.name ? ` (${message.name})` : '';
        const content = String(message.mes || '').trim();

        return `${role}${name}: ${content}`;
    }).filter(Boolean).join('\n\n');
}

function parseMemories(answer) {
    const cleaned = String(answer || '')
        .replace(/```[\s\S]*?```/g, '')
        .trim();

    if (!cleaned || /NO_IMPORTANT_MEMORIES/i.test(cleaned)) {
        return [];
    }

    return cleaned
        .split('\n')
        .map(line => line.trim())
        .map(line => line.replace(/^[-*•]\s*/, ''))
        .map(line => line.replace(/^\d+[.)]\s*/, ''))
        .filter(line => line.length > 10)
        .filter(line => !/^важные воспоминания:?$/i.test(line));
}

function normalizeMemory(text) {
    return text.toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function mergeMemories(existing, incoming) {
    const result = [...existing];

    for (const text of incoming) {
        const normalized = normalizeMemory(text);

        if (!normalized) continue;

        const duplicate = result.some(memory => {
            const old = normalizeMemory(memory.text);
            return old === normalized ||
                old.includes(normalized) ||
                normalized.includes(old);
        });

        if (!duplicate) {
            result.push({
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                text,
                date: new Date().toISOString(),
            });
        }
    }

    return result;
}

async function generateAnalysis(data, messages, storedMemories) {
    const existing = storedMemories
    .map(memory =>
        `- ID: ${memory.id}\n  Текст: ${memory.text}`
    )
    .join('\n');
    const history = formatMessages(messages);

    const prompt = `
Ты помощник системы долговременной памяти.

Твоя задача — выделить действительно важные события,
факты и изменения в отношениях персонажей из переданного фрагмента истории.

Уже сохранённые воспоминания:
${existing || 'Пока нет.'}

Новый фрагмент истории:
${history}

Правила:
- Не выдумывай факты.
- Не сохраняй обычные реплики и мелкие бытовые действия.
- Сохраняй важные события, договорённости, изменения отношений,
  особенности персонажей и значимые детали сюжета.
Формат ответа — только корректный JSON без Markdown и пояснений.

Используй массив operations.

Допустимые операции:

1. ADD — новое важное воспоминание:
{
  "action": "ADD",
  "text": "Текст воспоминания"
}

2. UPDATE — уточнение существующего воспоминания:
{
  "action": "UPDATE",
  "memory_id": "ID существующей записи",
  "text": "Полный обновлённый текст"
}

3. Если изменений нет, верни пустой массив operations.

Правила:
- Не выдумывай факты.
- Не повторяй уже сохранённые события.
- UPDATE используй только для действительно того же события или факта.
- Для UPDATE копируй точный ID из списка существующих воспоминаний.
- Никогда не придумывай ID.
- Не удаляй важные подробности старой записи при обновлении.
- Не объединяй разные события.
- Пиши кратко и на русском языке.

Пример ответа:
{
  "operations": [
    {
      "action": "ADD",
      "text": "Мику и Женя познакомились в библиотеке."
    }
  ]
}
`;

    const request = data.context.generateRaw({
        prompt,
        responseLength: 350,
    });

    generationPending = true;

    request.then(
        () => { generationPending = false; },
        () => { generationPending = false; }
    );

    let timeoutId;
    let timedOut = false;

    const timeout = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
            timedOut = true;
            reject(new Error('MEMORY_TIMEOUT'));
        }, REQUEST_TIMEOUT);
    });

    try {
        const result = await Promise.race([request, timeout]);

        if (timedOut) {
            throw new Error('MEMORY_TIMEOUT');
        }

        return String(result ?? '').trim();
    } finally {
        clearTimeout(timeoutId);
    }
}

async function processQueue(force = false) {
    if (processing) return;

    if (generationPending) {
        showStatus('Предыдущий запрос ещё выполняется. Попробуй позже.');
        return;
    }

    const data = getChatData();

if (!data || !data.chat.length) {
    showStatus('Сначала открой чат с сообщениями.');
    return;
}

const chatKey = getMemoryChatKey();

if (!chatKey) {
    showStatus('Не удалось определить текущий чат.');
    return;
}

if (!force && !data.settings.enabled) return;
    const button = panel?.querySelector('#stm-test-ai');
    const resultBox = panel?.querySelector('#stm-ai-result');

    processing = true;

    if (button) button.disabled = true;

    let completed = 0;

    try {
    const migrated = await ensureMemoriesMigrated();

    if (!migrated || getMemoryChatKey() !== chatKey) {
        showStatus('Не удалось подготовить хранилище памяти.');
        return;
    }

    while (true) {
            const current = getChatData();

            if (!current || current.chat !== data.chat) {
                break;
            }

            const settings = current.settings;
            const start = settings.processedThrough;
            const total = current.chat.length;
            const initial = !settings.initialScanComplete;
            const pending = total - start;

            if (pending <= 0) {
                settings.initialScanComplete = true;
                await saveMemories();
                break;
            }

            if (!initial && !force && pending < settings.interval) {
                break;
            }

            const end = Math.min(
                total,
                start + settings.interval
            );

            const chunk = current.chat.slice(start, end);

            showStatus(
                initial
                    ? `Первичный анализ истории: ${start + 1}–${end} из ${total}...`
                    : `Анализ новых сообщений: ${start + 1}–${end}...`
            );

            if (resultBox) {
                resultBox.textContent = 'ИИ анализирует историю чата...';
            }

            const storedMemories = await getStoredMemories(chatKey);

if (getMemoryChatKey() !== chatKey) {
    break;
}

const answer = await generateAnalysis(
    current,
    chunk,
    storedMemories
);

            const latest = getChatData();

            if (!latest || latest.chat !== data.chat) {
                break;
            }

            const extracted = parseMemories(answer);

if (getMemoryChatKey() !== chatKey) {
    break;
}

const mergedMemories = mergeMemories(
    storedMemories,
    extracted
);

const newMemories = mergedMemories.filter(memory =>
    !storedMemories.some(old => old.id === memory.id)
);

for (const memory of newMemories) {
    const storageKey = `${chatKey}:${memory.id}`;

    await memoryStorage.setItem(storageKey, memory);

    const saved = await memoryStorage.getItem(storageKey);

    if (
        !saved ||
        saved.id !== memory.id ||
        saved.text !== memory.text
    ) {
        throw new Error(
            `Memory save verification failed: ${memory.id}`
        );
    }
}

if (getMemoryChatKey() !== chatKey) {
    break;
}

const previousProcessedThrough =
    latest.settings.processedThrough;

const previousInitialScanComplete =
    latest.settings.initialScanComplete;

latest.memories = mergedMemories;
latest.settings.processedThrough = end;

if (end >= latest.chat.length) {
    latest.settings.initialScanComplete = true;
}

try {
    await saveMemories();
} catch (error) {
    latest.settings.processedThrough = previousProcessedThrough;
    latest.settings.initialScanComplete =
        previousInitialScanComplete;

    throw error;
}

            completed += chunk.length;

            if (resultBox) {
                resultBox.textContent = extracted.length
                    ? `Найдено новых воспоминаний: ${extracted.length}\n\n${extracted.join('\n')}`
                    : 'В этом фрагменте новых важных воспоминаний не найдено.';
            }

            renderMemories();

            if (!force && latest.settings.initialScanComplete) {
                const remaining =
                    latest.chat.length - latest.settings.processedThrough;

                if (remaining < latest.settings.interval) break;
            }

            if (force && latest.settings.processedThrough >= latest.chat.length) {
                break;
            }
        }

        const latest = getChatData();

        if (latest) {
            const remaining =
                latest.chat.length - latest.settings.processedThrough;

            showStatus(
                remaining > 0
                    ? `Готово. В очереди осталось сообщений: ${remaining}.`
                    : `Анализ завершён. Обработано сообщений: ${completed}. 💙`
            );
        }
    } catch (error) {
        console.error(`[${MODULE_NAME}] Analysis failed:`, error);

        if (error.message === 'MEMORY_TIMEOUT') {
            showStatus('Ошибка: время ожидания истекло (90 секунд). Попробуй позже.');
            if (resultBox) {
                resultBox.textContent =
                    'Модель не ответила за 90 секунд. Необработанные сообщения сохранены в очереди.';
            }
        } else {
            showStatus('Ошибка анализа. Необработанные сообщения сохранены в очереди.');
            if (resultBox) {
                resultBox.textContent = 'Не удалось получить ответ от модели.';
            }
        }
    } finally {
        processing = false;

        if (button) button.disabled = false;
    }
}

function onNewMessage() {
    const data = getChatData();
    if (!data || !data.settings.enabled) return;

    const pending =
        data.chat.length - data.settings.processedThrough;

    if (!data.settings.initialScanComplete || pending >= data.settings.interval) {
        processQueue(false);
    }
}

function init() {
    const context = SillyTavern.getContext();

    createPanel();

    if (context.eventSource && context.event_types) {
        const events = context.event_types;

        if (events.CHAT_CHANGED) {
            context.eventSource.on(events.CHAT_CHANGED, () => {
                refreshPanel();
                processQueue(false);
            });
        }

        if (events.MESSAGE_SENT) {
            context.eventSource.on(events.MESSAGE_SENT, onNewMessage);
        }

        if (events.MESSAGE_RECEIVED) {
            context.eventSource.on(events.MESSAGE_RECEIVED, onNewMessage);
        }
    }

    console.log(`[${MODULE_NAME}] Extension loaded.`);
}

const context = SillyTavern.getContext();

if (context.eventSource && context.event_types) {
    context.eventSource.on(context.event_types.APP_READY, init);
} else {
    init();
}
