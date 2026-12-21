
const MODULE_NAME = 'SillyTavernMemories';
const DATA_KEY = 'silly_tavern_memories';

let panel = null;

function getChatData() {
    const context = SillyTavern.getContext();

    if (!context.chatMetadata || !context.chat) {
        return null;
    }

    if (!Array.isArray(context.chatMetadata[DATA_KEY])) {
        context.chatMetadata[DATA_KEY] = [];
    }

    return {
        context,
        memories: context.chatMetadata[DATA_KEY],
    };
}

async function saveMemories() {
    const data = getChatData();

    if (!data) {
        return false;
    }

    const { saveMetadata } = data.context;

    await saveMetadata();
    return true;
}

function createPanel() {
    if (panel) return;

    const container = document.querySelector('#extensions_settings2')
        || document.querySelector('#extensions_settings');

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
        .addEventListener('click', testAI);

    refreshPanel();
}


async function testAI() {
    const button = panel?.querySelector('#stm-test-ai');
    const resultBox = panel?.querySelector('#stm-ai-result');

    const context = SillyTavern.getContext();

    if (!context.chat || context.chat.length === 0) {
        showStatus('Сначала открой чат с сообщениями.');
        return;
    }

    if (typeof context.generateQuietPrompt !== 'function') {
        showStatus('Функция фоновой генерации недоступна.');
        return;
    }

    button.disabled = true;
    resultBox.textContent = 'ИИ анализирует историю чата...';
    showStatus('Отправляю запрос выбранной модели...');

    try {
        const result = await context.generateQuietPrompt({
            quietPrompt: `
Ты помощник системы долговременной памяти.

Проанализируй историю чата выше.

Выдели до трёх действительно важных событий,
фактов или изменений в отношениях персонажей.

Не выдумывай информацию.
Не пересказывай обычные реплики.
Пиши кратко на русском языке.

Если важных событий нет, так и скажи.
Верни только результат анализа.
            `,
            responseLength: 180,
            quietName: 'SillyTavern Memories',
            removeReasoning: true,
        });

        const answer = String(result ?? '').trim();

        resultBox.textContent = answer || 'Модель вернула пустой ответ.';

        showStatus('Проверка завершена. Память не изменена! 💙');

    } catch (error) {
        console.error(`[${MODULE_NAME}] AI test failed:`, error);

        resultBox.textContent = 'Не удалось получить ответ от модели.';
        showStatus('Ошибка анализа. Проверь консоль.');
    } finally {
        button.disabled = false;
    }
}

function renderMemories() {
    const list = panel?.querySelector('#stm-memory-list');
    if (!list) return;

    list.replaceChildren();

    const data = getChatData();

    if (!data) {
        showStatus('Открой чат, чтобы работать с памятью.');
        return;
    }

    showStatus(`Воспоминаний: ${data.memories.length}`);

    if (data.memories.length === 0) {
        const empty = document.createElement('p');
        empty.textContent = 'Пока воспоминаний нет.';
        list.appendChild(empty);
        return;
    }

    data.memories.forEach((memory, index) => {
        const card = document.createElement('div');
        card.className = 'stm-memory-card';

        const text = document.createElement('p');
        text.textContent = memory.text;

        const date = document.createElement('small');
        date.textContent = new Date(memory.date).toLocaleString();

        const remove = document.createElement('button');
        remove.className = 'menu_button';
        remove.textContent = 'Удалить';

        remove.addEventListener('click', () => {
            deleteMemory(index);
        });

        card.append(text, date, remove);
        list.appendChild(card);
    });
}

async function addMemory() {
    const input = panel?.querySelector('#stm-new-memory');
    const text = input?.value.trim();

    if (!text) {
        showStatus('Сначала напиши воспоминание.');
        return;
    }

    const data = getChatData();

    if (!data) {
        showStatus('Сначала открой чат.');
        return;
    }

    data.memories.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        text,
        date: new Date().toISOString(),
    });

    try {
        await saveMemories();
        input.value = '';
        renderMemories();
        showStatus('Воспоминание сохранено! 💙');
    } catch (error) {
        console.error(`[${MODULE_NAME}] Save failed:`, error);
        showStatus('Ошибка сохранения. Проверь консоль.');
    }
}

async function deleteMemory(index) {
    const data = getChatData();

    if (!data || !data.memories[index]) return;

    if (!confirm('Удалить это воспоминание?')) return;

    data.memories.splice(index, 1);

    try {
        await saveMemories();
        renderMemories();
        showStatus('Воспоминание удалено.');
    } catch (error) {
        console.error(`[${MODULE_NAME}] Delete failed:`, error);
        showStatus('Не удалось сохранить изменения.');
    }
}

function refreshPanel() {
    if (panel) {
        renderMemories();
    }
}

function init() {
    const context = SillyTavern.getContext();

    createPanel();

    if (context.eventSource && context.event_types) {
        context.eventSource.on(
            context.event_types.CHAT_CHANGED,
            refreshPanel
        );
    }

    console.log(`[${MODULE_NAME}] Extension loaded.`);
}

const context = SillyTavern.getContext();

if (context.eventSource && context.event_types) {
    context.eventSource.on(context.event_types.APP_READY, init);
} else {
    init();
}
