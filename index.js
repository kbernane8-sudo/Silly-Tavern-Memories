import { getCurrentChatId } from '../../../../script.js';
const localforage = window.localforage;
const MODULE_NAME = 'SillyTavernMemories';

const DATA_KEY = 'silly_tavern_memories';
const SETTINGS_KEY = 'silly_tavern_memories_settings';

const STORAGE_NAME = 'SillyTavern_Memories';
const STORAGE_STORE = 'memories';

const TARGET_MEMORY_CAPACITY = 10_000_000;

const MIN_MEMORIES_PER_ANALYSIS = 100;
const MAX_MEMORIES_PER_ANALYSIS = 1000;

const INDEX_VERSION = 1;
const TOKEN_POSTING_PAGE_SIZE = 256;

const DEFAULT_SETTINGS = {
    enabled: false,
    interval: 20,
    processedThrough: 0,
    initialScanComplete: false,
};

const memoryStorage = localforage.createInstance({
    name: STORAGE_NAME,
    storeName: STORAGE_STORE,
});

let processing = false;
let generationPending = false;
let migrationReady = false;

let migrationChatKey = null;

const migrationPromises = new Map();

let extensionContext = null;
let panelElement = null;

let currentChatKey = null;

let statusTimeout = null;

function getCurrentStorageKey() {
    const chatId = getCurrentChatId();

    if (!chatId) {
        return null;
    }

    return `chat:${chatId}`;
}
function getChatPrefix(chatKey) {
    return `chat:${chatKey}:`;
}

function getMemoryKey(chatKey, memoryId) {
    return `${getChatPrefix(chatKey)}memory:${memoryId}`;
}

function getSettingsKey(chatKey) {
    return `${getChatPrefix(chatKey)}settings`;
}

function getMigrationKey(chatKey) {
    return `${getChatPrefix(chatKey)}migration_complete`;
}

function getIndexMetaKey(chatKey) {
    return `${getChatPrefix(chatKey)}index:meta`;
}

function getTokenMetaKey(chatKey, token) {
    return `${getChatPrefix(chatKey)}index:token:${token}`;
}

function getTokenPageKey(chatKey, token, page) {
    return `${getChatPrefix(chatKey)}index:${token}:page:${page}`;
}

function createMemoryId() {
    return `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function normalizeText(value) {
    if (typeof value !== 'string') {
        return '';
    }

    return value
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeToken(value) {
    return normalizeText(value)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '');
}

function getTokens(text) {
    const words = normalizeText(text)
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(word => word.length >= 2);

    return [...new Set(words)];
}

function createDefaultSettings() {
    return { ...DEFAULT_SETTINGS };
}

async function getChatSettings(chatKey) {
    const key = getSettingsKey(chatKey);
    const saved = await memoryStorage.getItem(key);

    if (!saved || typeof saved !== 'object') {
        return createDefaultSettings();
    }

    return {
        ...createDefaultSettings(),
        ...saved,
    };
}

async function saveChatSettings(chatKey, settings) {
    if (!chatKey) return;

    await memoryStorage.setItem(
        getSettingsKey(chatKey),
        settings,
    );
}

async function getStoredMemory(chatKey, memoryId) {
    if (!chatKey || !memoryId) return null;

    return await memoryStorage.getItem(
        getMemoryKey(chatKey, memoryId),
    );
}

async function saveStoredMemory(chatKey, memory) {
    if (!chatKey || !memory || !memory.id) {
        throw new Error('Невозможно сохранить воспоминание.');
    }

    const normalized = {
        ...memory,
        id: String(memory.id),
        text: normalizeText(memory.text),
        updatedAt: Date.now(),
    };

    if (!normalized.text) {
        throw new Error('Текст воспоминания пуст.');
    }

    try {
        await memoryStorage.setItem(
            getMemoryKey(chatKey, normalized.id),
            normalized,
        );
    } catch (error) {
        const isQuotaError =
            error?.name === 'QuotaExceededError' ||
            error?.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
            error?.code === 22 ||
            error?.code === 1014;

    if (isQuotaError) {
    const quotaError = new Error(
        'Браузерное хранилище заполнено. Не удалось сохранить воспоминание.',
    );

    quotaError.code = 'STMEM_QUOTA_EXCEEDED';

    throw quotaError;
        }

        throw error;
    }

    return normalized;
}
function isStorageQuotaError(error) {
    return (
        error?.code === 'STMEM_QUOTA_EXCEEDED' ||
        error?.name === 'QuotaExceededError' ||
        error?.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        error?.code === 22 ||
        error?.code === 1014
    );
}
async function deleteStoredMemory(chatKey, memoryId) {
    if (!chatKey || !memoryId) return;

    await memoryStorage.removeItem(
        getMemoryKey(chatKey, memoryId),
    );
}
async function addManualMemory(text) {
    const chatKey = getCurrentStorageKey();

    if (!chatKey) {
        throw new Error('Сначала открой чат.');
    }

    const normalizedText = normalizeText(text);

    if (!normalizedText) {
        throw new Error('Текст воспоминания пуст.');
    }

    await ensureMigration(chatKey);
    await ensureSearchIndex(chatKey);

    const now = Date.now();

    const memory = {
        id: createMemoryId(),
        text: normalizedText,
        createdAt: now,
        updatedAt: now,
        source: 'manual',
    };

    await saveStoredMemory(chatKey, memory);
    await addToSearchIndex(chatKey, memory);

    if (getCurrentStorageKey() === chatKey) {
        await renderMemories(chatKey);
    }

    return memory;
}
async function getStoredMemoryCount(chatKey) {
    if (!chatKey) return 0;

    const prefix = `${getChatPrefix(chatKey)}memory:`;
    let count = 0;

    await memoryStorage.iterate((value, key) => {
        if (
            typeof key === 'string' &&
            key.startsWith(prefix)
        ) {
            count++;
        }
    });

    return count;
}

async function getChatStorageUsage(chatKey) {
    if (!chatKey) return 0;

    const prefix = getChatPrefix(chatKey);
    let totalBytes = 0;

    await memoryStorage.iterate((value, key) => {
        if (
            typeof key !== 'string' ||
            !key.startsWith(prefix)
        ) {
            return;
        }

        const serializedValue = JSON.stringify(value);

        totalBytes += new TextEncoder().encode(key).length;
        totalBytes += new TextEncoder().encode(
            serializedValue,
        ).length;
    });

    return totalBytes;
}

function formatStorageSize(bytes) {
    if (bytes < 1024) {
        return `${bytes} Б`;
    }

    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(2)} КБ`;
    }

    if (bytes < 1024 * 1024 * 1024) {
        return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
    }

    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}
async function checkStorageAvailability() {
    if (
        !navigator.storage ||
        typeof navigator.storage.estimate !== 'function'
    ) {
        return {
            supported: false,
            warning: false,
            usage: null,
            quota: null,
        };
    }

    try {
        const estimate = await navigator.storage.estimate();

        const usage = estimate.usage;
        const quota = estimate.quota;

        if (
            typeof usage !== 'number' ||
            typeof quota !== 'number' ||
            quota <= 0
        ) {
            return {
                supported: false,
                warning: false,
                usage: null,
                quota: null,
            };
        }

        const usageRatio = usage / quota;

        return {
            supported: true,
            warning: usageRatio >= 0.9,
            usage,
            quota,
            usageRatio,
        };
    } catch (error) {
        console.warn(
            `[${MODULE_NAME}] Не удалось проверить хранилище:`,
            error,
        );

        return {
            supported: false,
            warning: false,
            usage: null,
            quota: null,
        };
    }
}
async function clearChatMemories(chatKey) {
    if (!chatKey) {
        throw new Error('Чат не выбран.');
    }

    const prefix = getChatPrefix(chatKey);
    const settingsKey = getSettingsKey(chatKey);
    const keysToDelete = [];

    await memoryStorage.iterate((value, key) => {
        if (
            typeof key === 'string' &&
            key.startsWith(prefix) &&
            key !== settingsKey
        ) {
            keysToDelete.push(key);
        }
    });

    for (const key of keysToDelete) {
        await memoryStorage.removeItem(key);
    }

    return keysToDelete.length;
}
async function getStoredMemories(chatKey, limit = 100) {
    if (!chatKey) return [];

    const prefix = `${getChatPrefix(chatKey)}memory:`;
    const memories = [];

    await memoryStorage.iterate((value, key) => {
        if (
            typeof key !== 'string' ||
            !key.startsWith(prefix)
        ) {
            return;
        }

        if (
            value &&
            typeof value === 'object' &&
            value.id &&
            value.text
        ) {
            memories.push(value);
        }
    });

    memories.sort((a, b) => {
        return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    return memories.slice(0, Math.max(0, limit));
}

async function getAllStoredMemories(chatKey) {
    if (!chatKey) return [];

    const prefix = `${getChatPrefix(chatKey)}memory:`;
    const memories = [];

    await memoryStorage.iterate((value, key) => {
        if (
            typeof key === 'string' &&
            key.startsWith(prefix) &&
            value &&
            typeof value === 'object' &&
            value.id &&
            value.text
        ) {
            memories.push(value);
        }
    });

    return memories;
}

function showStatus(message, duration = 5000) {
    const status = document.getElementById(
        `${MODULE_NAME}-status`,
    );

    if (!status) return;

    status.textContent = message;
    status.style.display = 'block';

    if (statusTimeout) {
        clearTimeout(statusTimeout);
    }

    if (duration > 0) {
        statusTimeout = setTimeout(() => {
            status.style.display = 'none';
        }, duration);
    }
}

function getLegacyChatData() {
    const context = extensionContext;

    if (!context || !context.chatMetadata) {
        return null;
    }

    return context.chatMetadata[DATA_KEY] || null;
}

function getLegacyAutoSettings() {
    const context = extensionContext;

    if (!context || !context.chatMetadata) {
        return null;
    }

    return context.chatMetadata[SETTINGS_KEY] || null;
}

async function migrateLegacyMemories(chatKey) {
    if (!chatKey) return;

    if (migrationPromises.has(chatKey)) {
        return migrationPromises.get(chatKey);
    }

    const migrationPromise = (async () => {
        const migrationKey = getMigrationKey(chatKey);
        const alreadyMigrated = await memoryStorage.getItem(
            migrationKey,
        );

        if (alreadyMigrated) return;

        const legacyData = getLegacyChatData();

        if (!legacyData) {
            await memoryStorage.setItem(migrationKey, true);
            return;
        }

        const legacyMemories = Array.isArray(legacyData.memories)
            ? legacyData.memories
            : [];

        for (const oldMemory of legacyMemories) {
            if (
                !oldMemory ||
                typeof oldMemory.text !== 'string'
            ) {
                continue;
            }

            const text = normalizeText(oldMemory.text);

            if (!text) continue;

            const memory = {
                id: oldMemory.id || createMemoryId(),
                text,
                createdAt: oldMemory.createdAt || Date.now(),
                updatedAt: oldMemory.updatedAt || Date.now(),
                source: oldMemory.source || 'migration',
            };

            await saveStoredMemory(chatKey, memory);
            await addToSearchIndex(chatKey, memory);
        }

        const oldSettings = legacyData.settings ||
            getLegacyAutoSettings();

        if (oldSettings && typeof oldSettings === 'object') {
            await saveChatSettings(chatKey, {
                ...createDefaultSettings(),
                ...oldSettings,
            });
        }

        await memoryStorage.setItem(migrationKey, true);
    })();

    migrationPromises.set(chatKey, migrationPromise);

    try {
        await migrationPromise;
    } finally {
        migrationPromises.delete(chatKey);
    }
}

async function ensureMigration(chatKey) {
    if (!chatKey) return;

    if (
        migrationReady &&
        migrationChatKey === chatKey
    ) {
        return;
    }

    await migrateLegacyMemories(chatKey);

    migrationReady = true;
    migrationChatKey = chatKey;
}

function tokenizeForIndex(text) {
    return getTokens(text)
        .map(normalizeToken)
        .filter(Boolean);
}

async function getIndexMeta(chatKey) {
    const key = getIndexMetaKey(chatKey);
    const meta = await memoryStorage.getItem(key);

    if (!meta || typeof meta !== 'object') {
        return {
            version: INDEX_VERSION,
            indexedMemories: 0,
            updatedAt: Date.now(),
        };
    }

    return {
        version: INDEX_VERSION,
        indexedMemories: meta.indexedMemories || 0,
        updatedAt: meta.updatedAt || Date.now(),
    };
}

async function saveIndexMeta(chatKey, meta) {
    await memoryStorage.setItem(
        getIndexMetaKey(chatKey),
        {
            ...meta,
            version: INDEX_VERSION,
            updatedAt: Date.now(),
        },
    );
}

async function getTokenMeta(chatKey, token) {
    return await memoryStorage.getItem(
        getTokenMetaKey(chatKey, token),
    );
}

async function saveTokenMeta(chatKey, token, meta) {
    await memoryStorage.setItem(
        getTokenMetaKey(chatKey, token),
        meta,
    );
}

function getMemoryTokenMarkerKey(chatKey, memoryId, token) {
    return `${getChatPrefix(chatKey)}index:memory:${memoryId}:${token}`;
}

async function addTokenPosting(chatKey, token, memoryId) {
    if (!token || !memoryId) return;

    const markerKey = getMemoryTokenMarkerKey(
        chatKey,
        memoryId,
        token,
    );

    const alreadyAdded = await memoryStorage.getItem(markerKey);

    if (alreadyAdded) return;

    let meta = await getTokenMeta(chatKey, token);

    if (!meta || typeof meta !== 'object') {
        meta = {
            count: 0,
            lastPage: 0,
        };
    }

    let pageNumber = meta.lastPage || 0;

    let pageKey = getTokenPageKey(
        chatKey,
        token,
        pageNumber,
    );

    let page = await memoryStorage.getItem(pageKey);

    if (!Array.isArray(page)) {
        page = [];
    }

    if (page.length >= TOKEN_POSTING_PAGE_SIZE) {
        pageNumber++;

        pageKey = getTokenPageKey(
            chatKey,
            token,
            pageNumber,
        );

        page = await memoryStorage.getItem(pageKey);

        if (!Array.isArray(page)) {
            page = [];
        }
    }

    if (!page.includes(memoryId)) {
        page.push(memoryId);

        await memoryStorage.setItem(
            pageKey,
            page,
        );

        meta.count = (meta.count || 0) + 1;
    }

    meta.lastPage = pageNumber;

    await saveTokenMeta(
        chatKey,
        token,
        meta,
    );

    await memoryStorage.setItem(markerKey, true);
}

async function addToSearchIndex(chatKey, memory) {
    if (
        !chatKey ||
        !memory ||
        !memory.id ||
        !memory.text
    ) {
        return;
    }

    const tokens = [
        ...new Set(tokenizeForIndex(memory.text)),
    ];

    if (!tokens.length) return;

    const tokenListKey =
        `${getChatPrefix(chatKey)}index:memory:${memory.id}:tokens`;

    const previousTokens = await memoryStorage.getItem(
        tokenListKey,
    );

    for (const token of tokens) {
        await addTokenPosting(
            chatKey,
            token,
            memory.id,
        );
    }

    await memoryStorage.setItem(
        tokenListKey,
        tokens,
    );

    if (!Array.isArray(previousTokens)) {
        const indexMeta = await getIndexMeta(chatKey);

        indexMeta.indexedMemories++;

        await saveIndexMeta(
            chatKey,
            indexMeta,
        );
    }
}

async function getTokenPostingPage(
    chatKey,
    token,
    pageNumber,
) {
    const key = getTokenPageKey(
        chatKey,
        token,
        pageNumber,
    );

    const page = await memoryStorage.getItem(key);

    return Array.isArray(page) ? page : [];
}

async function getTokenPostingSamples(
    chatKey,
    token,
    maxPages = 8,
) {
    const meta = await getTokenMeta(chatKey, token);

    if (!meta || !meta.count) {
        return [];
    }

    const lastPage = meta.lastPage || 0;

    const pageCount = lastPage + 1;

    const pagesToRead = Math.min(
        pageCount,
        maxPages,
    );

    const selectedPages = new Set();

    for (let i = 0; i < pagesToRead; i++) {
        const pageNumber = pagesToRead === 1
            ? 0
            : Math.floor(
                i * lastPage / (pagesToRead - 1),
            );

        selectedPages.add(pageNumber);
    }

    const results = [];

    for (const pageNumber of selectedPages) {
        const page = await getTokenPostingPage(
            chatKey,
            token,
            pageNumber,
        );

        results.push(...page);
    }

    return [...new Set(results)];
}

function calculateMemoryRelevance(memory, queryTokens) {
    if (!memory || !memory.text || !queryTokens.length) {
        return 0;
    }

    const memoryTokens = new Set(
        tokenizeForIndex(memory.text),
    );

    let score = 0;

    for (const token of queryTokens) {
        if (memoryTokens.has(token)) {
            score++;
        }
    }

    return score;
}

async function searchMemories(
    chatKey,
    query,
    options = {},
) {
    if (!chatKey) return [];

    const limit = Math.max(
        1,
        Math.min(options.limit || 20, 100),
    );

    const candidateLimit = 1200;

    const queryTokens = tokenizeForIndex(query);

    if (!queryTokens.length) return [];

    const tokenData = [];

    for (const token of queryTokens) {
        const meta = await getTokenMeta(
            chatKey,
            token,
        );

        if (!meta || !meta.count) continue;

        tokenData.push({
            token,
            count: meta.count,
        });
    }

    if (!tokenData.length) return [];

    tokenData.sort((a, b) => a.count - b.count);

    const candidates = new Set();

    for (const item of tokenData) {
        const remaining = candidateLimit - candidates.size;

        if (remaining <= 0) break;

        const ids = await getTokenPostingSamples(
            chatKey,
            item.token,
            8,
        );

        for (const id of ids) {
            candidates.add(id);

            if (candidates.size >= candidateLimit) {
                break;
            }
        }
    }

    if (!candidates.size) return [];

    const results = [];

    for (const memoryId of candidates) {
        const memory = await getStoredMemory(
            chatKey,
            memoryId,
        );

        if (!memory || !memory.text) continue;

        const score = calculateMemoryRelevance(
            memory,
            queryTokens,
        );

        if (score <= 0) continue;

        results.push({
            ...memory,
            relevance: score,
        });
    }

    results.sort((a, b) => {
        if (b.relevance !== a.relevance) {
            return b.relevance - a.relevance;
        }

        return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    return results.slice(0, limit);
}

async function ensureSearchIndex(chatKey) {
    if (!chatKey) return;

    const meta = await getIndexMeta(chatKey);

    if (meta.version === INDEX_VERSION) {
        return;
    }

    await saveIndexMeta(chatKey, {
        ...meta,
        version: INDEX_VERSION,
    });
}
async function removeFromSearchIndex(chatKey, memory) {
    if (!chatKey || !memory || !memory.id) return;

    const memoryId = String(memory.id);

    const tokenListKey =
        `${getChatPrefix(chatKey)}index:memory:${memoryId}:tokens`;

    let tokens = await memoryStorage.getItem(tokenListKey);

    // Поддержка старых записей, у которых ещё нет списка токенов.
    if (!Array.isArray(tokens)) {
        tokens = tokenizeForIndex(memory.text || '');
    }

    tokens = [...new Set(tokens)];

    if (!tokens.length) return;

    let wasIndexed = false;

    for (const token of tokens) {
        const markerKey = getMemoryTokenMarkerKey(
            chatKey,
            memoryId,
            token,
        );

        const marker = await memoryStorage.getItem(markerKey);

        if (marker) {
            wasIndexed = true;
        }

        const meta = await getTokenMeta(chatKey, token);

        if (!meta || !meta.count) continue;

        const lastPage = Number.isInteger(meta.lastPage)
            ? meta.lastPage
            : 0;

        const remainingIds = [];

        for (
            let pageNumber = 0;
            pageNumber <= lastPage;
            pageNumber++
        ) {
            const page = await getTokenPostingPage(
                chatKey,
                token,
                pageNumber,
            );

            for (const id of page) {
                if (String(id) !== memoryId) {
                    remainingIds.push(id);
                }
            }

            await memoryStorage.removeItem(
                getTokenPageKey(chatKey, token, pageNumber),
            );
        }

        const pages = [];

        for (
            let i = 0;
            i < remainingIds.length;
            i += TOKEN_POSTING_PAGE_SIZE
        ) {
            pages.push(
                remainingIds.slice(
                    i,
                    i + TOKEN_POSTING_PAGE_SIZE,
                ),
            );
        }

        for (let i = 0; i < pages.length; i++) {
            await memoryStorage.setItem(
                getTokenPageKey(chatKey, token, i),
                pages[i],
            );
        }

        if (remainingIds.length === 0) {
            await memoryStorage.removeItem(
                getTokenMetaKey(chatKey, token),
            );
        } else {
            await saveTokenMeta(chatKey, token, {
                count: remainingIds.length,
                lastPage: pages.length - 1,
            });
        }

        await memoryStorage.removeItem(markerKey);
    }

    await memoryStorage.removeItem(tokenListKey);

    // Уменьшаем счётчик только если запись действительно была в индексе.
    if (wasIndexed) {
        const indexMeta = await getIndexMeta(chatKey);

        indexMeta.indexedMemories = Math.max(
            0,
            (indexMeta.indexedMemories || 0) - 1,
        );

        await saveIndexMeta(chatKey, indexMeta);
    }
}
function formatMessages(messages) {
    if (!Array.isArray(messages)) return '';

    return messages.map(message => {
        const name = message.name ||
            message.author ||
            'Неизвестный';

        const text = normalizeText(
            message.mes || message.text || '',
        );

        if (!text) return '';

        return `${name}: ${text}`;
    }).filter(Boolean).join('\n');
}

function getMessageText(message) {
    if (!message || typeof message !== 'object') {
        return '';
    }

    return normalizeText(
        message.mes || message.text || '',
    );
}

function getMessageName(message) {
    if (!message || typeof message !== 'object') {
        return 'Неизвестный';
    }

    return message.name ||
        message.author ||
        (message.is_user ? 'Пользователь' : 'Персонаж');
}

function formatMessageForAnalysis(message, index) {
    const name = getMessageName(message);
    const content = getMessageText(message);

    if (!content) return '';

    return `[Сообщение ${index + 1}] ${name}: ${content}`;
}

function formatHistoryForAnalysis(messages) {
    if (!Array.isArray(messages)) return '';

    return messages
        .map((message, index) => {
            return formatMessageForAnalysis(
                message,
                index,
            );
        })
        .filter(Boolean)
        .join('\n\n');
}

function createAnalysisPrompt(history, existingMemories) {
    return `
Ты — помощник системы долговременной памяти
для ролевых историй SillyTavern.

Твоя задача — внимательно анализировать историю
и сохранять действительно важные воспоминания.

ОСНОВНЫЕ ПРАВИЛА:

1. Запоминай важные события, решения и обещания.
2. Запоминай изменения отношений персонажей.
3. Запоминай значимые факты о персонажах.
4. Запоминай важные детали общего сюжета.
5. Сохраняй последствия значимых событий.
6. Не придумывай события и факты.
7. Не сохраняй обычные приветствия и пустые разговоры.
8. Не создавай дубликаты существующих воспоминаний.
9. Если новое событие уточняет старое воспоминание,
   предложи обновить старую запись.
10. Не объединяй разные чаты и разные истории.

КОЛИЧЕСТВО:

Ориентир системы — от ${MIN_MEMORIES_PER_ANALYSIS}
до ${MAX_MEMORIES_PER_ANALYSIS} записей за операцию.

Однако это не приказ заполнять квоту.
Если важных воспоминаний меньше минимального числа,
верни только действительно важные записи.
Никогда не выдумывай факты ради количества.

УЖЕ СОХРАНЁННЫЕ ВОСПОМИНАНИЯ:

${existingMemories || 'Пока воспоминаний нет.'}

ИСТОРИЯ ДЛЯ АНАЛИЗА:

${history}

ФОРМАТ ОТВЕТА:

Верни только корректный JSON без Markdown.

{
  "memories": [
    {
      "action": "ADD",
      "id": null,
      "text": "Важное воспоминание"
    }
  ]
}

Для нового воспоминания используй action ADD.

Для изменения существующего используй action UPDATE
и укажи точный id существующей записи.

Если важных новых событий нет, верни:

{
  "memories": []
}
`;
}

function extractJsonResponse(response) {
    if (typeof response !== 'string') {
        throw new Error('ИИ вернул пустой ответ.');
    }

    const cleaned = response
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '');

    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');

    if (start === -1 || end === -1 || end <= start) {
        throw new Error('Не удалось найти JSON в ответе ИИ.');
    }

    return JSON.parse(
        cleaned.slice(start, end + 1),
    );
}

function normalizeMemoryOperation(operation) {
    if (!operation || typeof operation !== 'object') {
        return null;
    }

    const action = String(
        operation.action || '',
    ).toUpperCase();

    if (action !== 'ADD' && action !== 'UPDATE') {
        return null;
    }

    const text = normalizeText(operation.text);

    if (!text) return null;

    return {
        action,
        id: operation.id ? String(operation.id) : null,
        text,
    };
}

function parseMemoryOperations(response) {
    const parsed = extractJsonResponse(response);

    if (!parsed || !Array.isArray(parsed.memories)) {
        throw new Error('В ответе ИИ отсутствует список memories.');
    }

    return parsed.memories
        .map(normalizeMemoryOperation)
        .filter(Boolean)
        .slice(0, MAX_MEMORIES_PER_ANALYSIS);
}

async function applyMemoryOperations(
    chatKey,
    operations,
    allowedUpdates = [],
) {
    if (!chatKey || !Array.isArray(operations)) {
        return {
            added: 0,
            updated: 0,
            skipped: 0,
        };
    }

    const allowedIds = new Set(
        allowedUpdates.map(memory => String(memory.id)),
    );

    const result = {
        added: 0,
        updated: 0,
        skipped: 0,
    };

    for (const operation of operations) {
        if (operation.action === 'ADD') {
            const memory = {
                id: createMemoryId(),
                text: operation.text,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                source: 'ai',
            };

            await saveStoredMemory(chatKey, memory);
            await addToSearchIndex(chatKey, memory);

            result.added++;
            continue;
        }

        if (
            operation.action === 'UPDATE' &&
            operation.id &&
            allowedIds.has(operation.id)
        ) {
            const existing = await getStoredMemory(
                chatKey,
                operation.id,
            );

            if (!existing) {
                result.skipped++;
                continue;
            }

            // Сначала удаляем старый текст из поискового индекса.
await removeFromSearchIndex(chatKey, existing);

const updated = {
    ...existing,
    text: operation.text,
    updatedAt: Date.now(),
};

// Сохраняем обновлённое воспоминание и индексируем его заново.
await saveStoredMemory(chatKey, updated);
await addToSearchIndex(chatKey, updated);

            result.updated++;
            continue;
        }

        result.skipped++;
    }

    return result;
}

function getAnalysisRange(settings, chatLength) {
    const start = Math.max(
        0,
        Math.min(settings.processedThrough || 0, chatLength),
    );

    const interval = Math.max(
        1,
        Number(settings.interval) || DEFAULT_SETTINGS.interval,
    );

    const end = Math.min(
        chatLength,
        start + interval,
    );

    return {
        start,
        end,
        messages: end > start,
    };
}

function getRelevantExistingMemoryText(memories) {
    if (!Array.isArray(memories) || !memories.length) {
        return '';
    }

    return memories
        .map(memory => {
            return `ID: ${memory.id}\n${memory.text}`;
        })
        .join('\n\n');
}

async function requestMemoryAnalysis(history, existingMemories) {
    const prompt = createAnalysisPrompt(
        history,
        getRelevantExistingMemoryText(existingMemories),
    );

    const context = extensionContext;

    if (!context || typeof context.generateRaw !== 'function') {
        throw new Error(
            'Не найден API генерации SillyTavern.',
        );
    }

    return await context.generateRaw({
        prompt,
        responseLength: 3500,
    });
}

async function processQueue(force = false) {
    if (processing) return;

    if (generationPending) {
        showStatus('Предыдущая генерация ещё выполняется.');
        return;
    }

    const chatKey = getCurrentStorageKey();

    if (!chatKey) {
        showStatus('Сначала открой чат.');
        return;
    }

    processing = true;

    try {
        await ensureMigration(chatKey);
        await ensureSearchIndex(chatKey);

        const context = extensionContext;

        if (!context || !Array.isArray(context.chat)) {
            throw new Error('Не удалось получить историю чата.');
        }

        const chat = context.chat;
        const settings = await getChatSettings(chatKey);

        const range = getAnalysisRange(
            settings,
            chat.length,
        );

        if (!range.messages) {
            showStatus('Новых сообщений для анализа нет.');
            return;
        }

        showStatus('Анализирую историю чата…', 0);

        const historyMessages = chat.slice(
            range.start,
            range.end,
        );

        const history = formatHistoryForAnalysis(
            historyMessages,
        );

        if (!history.trim()) {
            settings.processedThrough = range.end;

            await saveChatSettings(
                chatKey,
                settings,
            );

            showStatus('В выбранном фрагменте нет текста.');
            return;
        }

        const relevantMemories = await searchMemories(
            chatKey,
            history,
            {
                limit: 100,
            },
        );

        const response = await requestMemoryAnalysis(
            history,
            relevantMemories,
        );

        const operations = parseMemoryOperations(
            response,
        );

        const result = await applyMemoryOperations(
            chatKey,
            operations,
            relevantMemories,
        );

        settings.processedThrough = range.end;

        if (range.end >= chat.length) {
            settings.initialScanComplete = true;
        }

        await saveChatSettings(
            chatKey,
            settings,
        );

        showStatus(
            `Готово. Новых: ${result.added}, обновлено: ${result.updated}.`,
        );

        await renderMemories(chatKey);
    } catch (error) {
        console.error(
            `[${MODULE_NAME}] Ошибка анализа:`,
            error,
        );

        showStatus(
            `Ошибка анализа: ${error.message || error}`,
            10000,
        );
    } finally {
        processing = false;
    }
}

function onNewMessage() {
    const chatKey = getCurrentStorageKey();

    if (!chatKey) return;

    if (processing || generationPending) return;

    getChatSettings(chatKey)
        .then(settings => {
            if (!settings.enabled) return;

            const chat = extensionContext?.chat;

            if (!Array.isArray(chat)) return;

            const pending = chat.length -
                (settings.processedThrough || 0);

            if (
                !settings.initialScanComplete ||
                pending >= settings.interval
            ) {
                processQueue(false);
            }
        })
        .catch(error => {
            console.error(
                `[${MODULE_NAME}] Ошибка проверки очереди:`,
                error,
            );
        });
}

async function toggleAutomaticMemory(enabled) {
    const chatKey = getCurrentStorageKey();

    if (!chatKey) return;

    const settings = await getChatSettings(chatKey);

    settings.enabled = Boolean(enabled);

    await saveChatSettings(
        chatKey,
        settings,
    );

    showStatus(
        enabled
            ? 'Автоматическая память включена.'
            : 'Автоматическая память выключена.',
    );
}

function createPanel() {
    const panel = document.createElement('div');

    panel.id = `${MODULE_NAME}-panel`;
    panel.className = 'extension_container';

    panel.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>SillyTavern Memories 💙</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>

            <div class="inline-drawer-content">
                <div class="silly-tavern-memories">
                    <div class="stmem-controls">
                        <label class="stmem-setting">
                            <input
                                type="checkbox"
                                id="${MODULE_NAME}-auto"
                            >
                            <span>Автоматическая память</span>
                        </label>

                        <label class="stmem-setting">
                            <span>Интервал анализа:</span>
                            <input
                                type="number"
                                id="${MODULE_NAME}-interval"
                                min="1"
                                max="200"
                                value="${DEFAULT_SETTINGS.interval}"
                            >
                        </label>

                        <div class="stmem-buttons">
                            <button type="button" id="${MODULE_NAME}-analyze">
                                Анализировать историю
                            </button>

                            <button type="button" id="${MODULE_NAME}-refresh">
                                Обновить список
                            </button>
                        </div>
                    </div>

                    <div
                        id="${MODULE_NAME}-status"
                        class="stmem-status"
                        style="display:none"
                    ></div>

                    <div class="stmem-library">
                        <div class="stmem-library-header">
    <strong>Библиотека воспоминаний</strong>
    <span id="${MODULE_NAME}-count">0</span>
</div>
<div class="stmem-storage-usage">
    Занято хранилища:
    <span id="${MODULE_NAME}-storage-usage">0 Б</span>
</div>

<div class="stmem-manual-add">
    <button
        type="button"
        id="${MODULE_NAME}-add-toggle"
    >
        + Добавить воспоминание
    </button>

    <div
        id="${MODULE_NAME}-add-form"
        style="display:none"
    >
        <textarea
            id="${MODULE_NAME}-add-text"
            placeholder="Напиши важное воспоминание..."
            rows="4"
        ></textarea>

        <div class="stmem-buttons">
            <button
                type="button"
                id="${MODULE_NAME}-add-save"
            >
                Сохранить
            </button>

            <button
                type="button"
                id="${MODULE_NAME}-add-cancel"
            >
                Отмена
            </button>
        </div>
    </div>
</div>

<div class="stmem-buttons">
    <button
        type="button"
        id="${MODULE_NAME}-clear"
    >
        🗑️ Очистить память этого чата
    </button>
</div>

<div id="${MODULE_NAME}-memory-list">
    <p>Пока воспоминаний нет.</p>
</div>
                    </div>

                    <div class="stmem-capacity">
                        Целевой объём хранилища:
                        ${TARGET_MEMORY_CAPACITY.toLocaleString('ru-RU')}
                        воспоминаний.
                        <small>
                            Реальный объём зависит от ограничений браузера
                            и устройства.
                        </small>
                    </div>
                </div>
            </div>
        </div>
    `;

    return panel;
}

async function renderMemories(chatKey) {
    if (!chatKey) return;

    const list = document.getElementById(
        `${MODULE_NAME}-memory-list`,
    );

    const countElement = document.getElementById(
        `${MODULE_NAME}-count`,
    );

    const storageUsageElement = document.getElementById(
        `${MODULE_NAME}-storage-usage`,
    );

    if (!list || !countElement) return;

    const count = await getStoredMemoryCount(chatKey);
    const storageBytes = await getChatStorageUsage(chatKey);
    const storageStatus = await checkStorageAvailability();

    const memories = await getStoredMemories(
        chatKey,
        100,
    );

    countElement.textContent = count.toLocaleString('ru-RU');

    if (storageUsageElement) {
        storageUsageElement.textContent =
            formatStorageSize(storageBytes);
    }

    let warningElement = document.getElementById(
        `${MODULE_NAME}-storage-warning`,
    );

    if (!warningElement && storageUsageElement) {
        warningElement = document.createElement('p');
        warningElement.id = `${MODULE_NAME}-storage-warning`;
        warningElement.style.color = '#e6a23c';

        storageUsageElement.parentElement.appendChild(
            warningElement,
        );
    }

    if (warningElement) {
        warningElement.textContent = storageStatus.warning
            ? '⚠️ Внимание! Браузерное хранилище почти заполнено. Возможны проблемы с сохранением данных.'
            : '';

        warningElement.style.display = storageStatus.warning
            ? 'block'
            : 'none';
    }

    list.replaceChildren();

    if (!memories.length) {
        const empty = document.createElement('p');
        empty.textContent = 'Пока воспоминаний нет.';

        list.appendChild(empty);
        return;
    }

    for (const memory of memories) {
        const item = document.createElement('div');
        item.className = 'stmem-memory';

        const text = document.createElement('p');
        text.textContent = memory.text;

        const date = document.createElement('small');
        date.textContent = memory.updatedAt
            ? new Date(memory.updatedAt).toLocaleString('ru-RU')
            : '';

        const actions = document.createElement('div');
        actions.className = 'stmem-memory-actions';

        const editButton = document.createElement('button');
        editButton.textContent = '✏️ Изменить';

        const deleteButton = document.createElement('button');
        deleteButton.textContent = '🗑️ Удалить';

        // Редактирование воспоминания.
        editButton.addEventListener('click', () => {
            const editor = document.createElement('textarea');
            editor.value = memory.text;
            editor.rows = 3;

            const saveButton = document.createElement('button');
            saveButton.textContent = 'Сохранить';

            const cancelButton = document.createElement('button');
            cancelButton.textContent = 'Отмена';

            const editorActions = document.createElement('div');
            editorActions.append(saveButton, cancelButton);

            item.replaceChildren(
                editor,
                editorActions,
            );

            cancelButton.addEventListener('click', () => {
                renderMemories(chatKey);
            });

            saveButton.addEventListener('click', async () => {
                const newText = editor.value.trim();

                if (!newText) {
                    showStatus(
                        'Текст воспоминания не может быть пустым.',
                    );
                    return;
                }

                saveButton.disabled = true;

                try {
                    const updated = {
                        ...memory,
                        text: newText,
                        updatedAt: Date.now(),
                    };

                    await saveStoredMemory(chatKey, updated);

                    await removeFromSearchIndex(chatKey, memory);
                    await addToSearchIndex(chatKey, updated);

                    await renderMemories(chatKey);

                    showStatus('Воспоминание обновлено! 💙');
                } catch (error) {
                    console.error(
                        '[SillyTavern Memories] Edit memory error:',
                        error,
                    );

                    showStatus(
                        error.message ||
                        'Не удалось изменить воспоминание.',
                    );

                    saveButton.disabled = false;
                }
            });
        });

        // Удаление отдельного воспоминания.
        deleteButton.addEventListener('click', async () => {
            if (!confirm('Удалить это воспоминание?')) {
                return;
            }

            deleteButton.disabled = true;

            try {
                await removeFromSearchIndex(chatKey, memory);

                await deleteStoredMemory(
                    chatKey,
                    memory.id,
                );

                await renderMemories(chatKey);

                showStatus('Воспоминание удалено.');
            } catch (error) {
                console.error(
                    '[SillyTavern Memories] Delete memory error:',
                    error,
                );

                showStatus(
                    error.message ||
                    'Не удалось удалить воспоминание.',
                );

                deleteButton.disabled = false;
            }
        });

        actions.append(editButton, deleteButton);
        item.append(text, date, actions);

        list.appendChild(item);
    }
}

async function updatePanelForCurrentChat() {
    const chatKey = getCurrentStorageKey();

    currentChatKey = chatKey;

    if (!chatKey) {
        showStatus('Открой чат, чтобы использовать память.');
        return;
    }

    await ensureMigration(chatKey);

    const settings = await getChatSettings(chatKey);

    const autoCheckbox = document.getElementById(
        `${MODULE_NAME}-auto`,
    );

    const intervalInput = document.getElementById(
        `${MODULE_NAME}-interval`,
    );

    if (autoCheckbox) {
        autoCheckbox.checked = settings.enabled;
    }

    if (intervalInput) {
        intervalInput.value = settings.interval;
    }

    await renderMemories(chatKey);
}

function bindPanelEvents() {
    const autoCheckbox = document.getElementById(
        `${MODULE_NAME}-auto`,
    );

    const intervalInput = document.getElementById(
        `${MODULE_NAME}-interval`,
    );

    const analyzeButton = document.getElementById(
        `${MODULE_NAME}-analyze`,
    );

    const refreshButton = document.getElementById(
        `${MODULE_NAME}-refresh`,
    );

    autoCheckbox?.addEventListener('change', async event => {
        await toggleAutomaticMemory(event.target.checked);
    });

    intervalInput?.addEventListener('change', async event => {
        const chatKey = getCurrentStorageKey();

        if (!chatKey) return;

        const value = Number(event.target.value);

        const interval = Math.max(
            1,
            Math.min(
                200,
                Number.isFinite(value)
                    ? Math.floor(value)
                    : DEFAULT_SETTINGS.interval,
            ),
        );

        event.target.value = interval;

        const settings = await getChatSettings(chatKey);

        settings.interval = interval;

        await saveChatSettings(chatKey, settings);

        showStatus(`Интервал анализа: ${interval} сообщений.`);
    });

    analyzeButton?.addEventListener('click', () => {
        processQueue(true);
    });

    refreshButton?.addEventListener('click', async () => {
        await updatePanelForCurrentChat();

        showStatus('Список воспоминаний обновлён.');
    });

    const addToggleButton = document.getElementById(
        `${MODULE_NAME}-add-toggle`,
    );

    const addForm = document.getElementById(
        `${MODULE_NAME}-add-form`,
    );

    const addText = document.getElementById(
        `${MODULE_NAME}-add-text`,
    );

    const addSaveButton = document.getElementById(
        `${MODULE_NAME}-add-save`,
    );

    const addCancelButton = document.getElementById(
        `${MODULE_NAME}-add-cancel`,
    );

    addToggleButton?.addEventListener('click', () => {
        if (!addForm) return;

        addForm.style.display =
            addForm.style.display === 'none'
                ? 'block'
                : 'none';
    });
    addCancelButton?.addEventListener('click', () => {
        if (addText) {
            addText.value = '';
        }

        if (addForm) {
            addForm.style.display = 'none';
        }
    });

    addSaveButton?.addEventListener('click', async () => {
        if (!addText || !addSaveButton) return;

        const text = addText.value;

        addSaveButton.disabled = true;

        try {
            await addManualMemory(text);

            addText.value = '';

            if (addForm) {
                addForm.style.display = 'none';
            }

            showStatus('Воспоминание успешно добавлено! 💙');
        } catch (error) {
            console.error(
                '[SillyTavern Memories] Manual memory error:',
                error,
            );

            showStatus(error.message || 'Не удалось сохранить воспоминание.');
        } finally {
            addSaveButton.disabled = false;
        }
    });
    const clearButton = document.getElementById(
        `${MODULE_NAME}-clear`,
    );

    clearButton?.addEventListener('click', async () => {
        const chatKey = getCurrentStorageKey();

        if (!chatKey) {
            showStatus('Сначала открой чат.');
            return;
        }

        const confirmed = confirm(
            'Ты действительно хочешь удалить ВСЕ воспоминания этого чата? Это действие нельзя отменить.',
        );

        if (!confirmed) return;

        clearButton.disabled = true;

        try {
            await clearChatMemories(chatKey);

            await renderMemories(chatKey);

            showStatus('Память текущего чата очищена. 💙');
        } catch (error) {
            console.error(
                '[SillyTavern Memories] Clear memory error:',
                error,
            );

            showStatus(
                error.message || 'Не удалось очистить память.',
            );
        } finally {
            clearButton.disabled = false;
        }
    });
}
function mountPanel() {
    const existing = document.getElementById(
        `${MODULE_NAME}-panel`,
    );

    if (existing) {
        existing.remove();
    }

    const container =
        document.querySelector('#extensions_settings2') ||
        document.querySelector('#extensions_settings');

    if (!container) {
        console.warn(`[${MODULE_NAME}] Settings panel not found.`);
        return;
    }

    panelElement = createPanel();

    container.appendChild(panelElement);

    bindPanelEvents();
}

function getSillyTavernContext() {
    if (
        typeof globalThis.SillyTavern?.getContext !== 'function'
    ) {
        throw new Error(
            'Не удалось получить контекст SillyTavern.',
        );
    }

    return globalThis.SillyTavern.getContext();
}

function buildMemoryContext(memories) {
    if (!Array.isArray(memories) || !memories.length) {
        return '';
    }

    const entries = memories.map((memory, index) => {
        return `${index + 1}. ${memory.text}`;
    });

    return [
        'ВАЖНЫЕ ВОСПОМИНАНИЯ ИЗ ПРОШЛОГО:',
        '',
        ...entries,
        '',
        'Учитывай эти события и факты при продолжении истории.',
        'Не пересказывай воспоминания без необходимости.',
        'Не противоречь сохранённым событиям.',
        'Если воспоминание не относится к текущей ситуации,',
        'не нужно искусственно упоминать его.',
    ].join('\n');
}

async function getRelevantMemoriesForGeneration(chatKey, chat) {
    if (!chatKey || !Array.isArray(chat)) {
        return [];
    }

    const recentMessages = chat.slice(-12);

    const query = formatMessages(recentMessages);

    if (!query.trim()) return [];

    return await searchMemories(
        chatKey,
        query,
        {
            limit: 20,
        },
    );
}

globalThis.sillyTavernMemoriesGenerateInterceptor =
    async function(chat, contextSize, abort, type) {
        if (!Array.isArray(chat)) return;

        const chatKey = getCurrentStorageKey();

        if (!chatKey) return;

        try {
            await ensureMigration(chatKey);
            await ensureSearchIndex(chatKey);

            generationPending = true;

            const memories = await getRelevantMemoriesForGeneration(
                chatKey,
                chat,
            );

            if (!memories.length) return;

            const memoryContext = buildMemoryContext(memories);

            if (!memoryContext) return;

            chat.unshift({
                name: 'System',
                is_user: false,
                is_system: true,
                mes: memoryContext,
                extra: {
                    type: 'silly_tavern_memories',
                },
            });
        } catch (error) {
            console.error(
                `[${MODULE_NAME}] Ошибка внедрения памяти:`,
                error,
            );
        } finally {
            generationPending = false;
        }
    };

function bindSillyTavernEvents(context) {
    if (
        !context ||
        !context.eventSource ||
        typeof context.eventSource.on !== 'function'
    ) {
        console.warn(
            `[${MODULE_NAME}] EventSource недоступен.`,
        );

        return;
    }

    const events = context.event_types || {};

    const messageReceived = events.MESSAGE_RECEIVED;
    const chatChanged = events.CHAT_CHANGED;
    const chatCreated = events.CHAT_CREATED;

    if (messageReceived) {
        context.eventSource.on(
            messageReceived,
            () => {
                onNewMessage();
            },
        );
    }

    if (chatChanged) {
        context.eventSource.on(
            chatChanged,
            async () => {
                migrationReady = false;
                migrationChatKey = null;

                await updatePanelForCurrentChat();
            },
        );
    }

    if (chatCreated) {
        context.eventSource.on(
            chatCreated,
            async () => {
                migrationReady = false;
                migrationChatKey = null;

                await updatePanelForCurrentChat();
            },
        );
    }
}

async function initializeExtension() {
    try {
        extensionContext = getSillyTavernContext();

        if (!extensionContext) {
            throw new Error(
                'Контекст SillyTavern не найден.',
            );
        }

        mountPanel();

        bindSillyTavernEvents(extensionContext);

        const chatKey = getCurrentStorageKey();

        if (chatKey) {
            await ensureMigration(chatKey);
            await ensureSearchIndex(chatKey);
            await updatePanelForCurrentChat();
        }

        console.log(
            `[${MODULE_NAME}] Расширение успешно загружено.`,
        );
    } catch (error) {
        console.error(
            `[${MODULE_NAME}] Ошибка запуска:`,
            error,
        );

        showStatus(
            `Не удалось запустить расширение: ${error.message}`,
            0,
        );
    }
}

if (document.readyState === 'loading') {
    document.addEventListener(
        'DOMContentLoaded',
        initializeExtension,
        { once: true },
    );
} else {
    initializeExtension();
}
