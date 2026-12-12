interface DisplayResponse {
  image_url: string;
  date: string;
  title: string;
  artist: string;
  year: string;
  source_url: string;
}

// API Gateway endpoint of the painting backend (set after the first deploy).
const API_BASE = 'https://5s2jzxgw17.execute-api.us-east-1.amazonaws.com';
const API_URL = `${API_BASE}/api/display`;
const GENERATE_URL = `${API_BASE}/api/generate`;
const RELOAD_AFTER_SECONDS = 30;

function element(id: string): HTMLElement {
  return document.getElementById(id)!;
}

async function loadDaily(): Promise<void> {
  try {
    const response = await fetch(API_URL, { headers: { 'X-Device-Id': 'web-browser' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data: DisplayResponse = await response.json();

    const img = element('daily-image') as HTMLImageElement;
    img.src = data.image_url;
    img.alt = data.title;
    element('title').textContent = data.title;
    element('byline').textContent = [data.artist, data.year].filter(Boolean).join(', ');
    (element('source') as HTMLAnchorElement).href = data.source_url;

    element('loading').hidden = true;
    element('content').hidden = false;
  } catch (err) {
    console.error('Failed to load the daily painting:', err);
    element('loading').hidden = true;
    element('error').hidden = false;
  }
}

async function pickAnother(event: Event): Promise<void> {
  const btn = event.currentTarget as HTMLButtonElement;
  const status = btn.parentElement!.querySelector('.generate-status') as HTMLElement;
  btn.disabled = true;

  try {
    const response = await fetch(GENERATE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (response.status !== 202) throw new Error(`HTTP ${response.status}`);

    let remaining = RELOAD_AFTER_SECONDS;
    const tick = setInterval(() => {
      remaining -= 1;
      status.textContent = `Fetching a painting... reloading in ${remaining}s`;
      if (remaining <= 0) {
        clearInterval(tick);
        location.reload();
      }
    }, 1000);
  } catch (err) {
    status.textContent = `Error: ${err}`;
    btn.disabled = false;
  }
}

element('generate-btn').addEventListener('click', pickAnother);
element('generate-btn-error').addEventListener('click', pickAnother);

loadDaily();
