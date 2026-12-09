// OpenRouter calls: chat completions for the narrator, POST /api/v1/images for the painter.
// https://openrouter.ai/docs/guides/overview/multimodal/image-generation
import { config } from './config.mjs';

async function post(path, body, timeoutMs) {
  if (!config.openrouterKey) throw new Error('OPENROUTER_API_KEY is not set');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(config.openrouterBase + path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.openrouterKey}`,
        'content-type': 'application/json',
        'x-title': 'demoepos',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!response.ok || json?.error) {
      const message = json?.error?.message || text.slice(0, 300) || response.statusText;
      throw new Error(`OpenRouter ${path} ${response.status}: ${message}`);
    }
    if (!json) throw new Error(`OpenRouter ${path}: response was not JSON`);
    return json;
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`OpenRouter ${path}: timed out after ${Math.round(timeoutMs / 1000)} s`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Models sometimes wrap JSON in a code fence or add a sentence around it.
export function parseJsonLoose(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(raw); } catch {}
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(raw.slice(start, end + 1));
  throw new Error('model did not return JSON');
}

// Returns { value, cost, model }.
export async function chatJson({ system, user, maxTokens = 6000 }) {
  const models = [config.textModel, ...config.textFallbacks].filter(Boolean);
  const json = await post('/chat/completions', {
    model: models[0],
    ...(models.length > 1 ? { models } : {}),
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    response_format: { type: 'json_object' },
    max_tokens: maxTokens,
    temperature: 0.9,
  }, 120_000);
  const content = json.choices?.[0]?.message?.content;
  const text = Array.isArray(content) ? content.map(part => part.text || '').join('') : content;
  return { value: parseJsonLoose(text), cost: Number(json.usage?.cost) || 0, model: json.model || models[0] };
}

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

// references: [{ bytes: Buffer, mediaType }]. Returns { bytes, ext, cost }.
export async function paint({ prompt, references = [], aspectRatio = '16:9' }) {
  const json = await post('/images', {
    model: config.imageModel,
    prompt,
    aspect_ratio: aspectRatio,
    ...(config.imageQuality ? { quality: config.imageQuality } : {}),
    ...(config.imageFormat ? { output_format: config.imageFormat } : {}),
    ...(references.length ? {
      input_references: references.map(ref => ({
        type: 'image_url',
        image_url: { url: `data:${ref.mediaType};base64,${ref.bytes.toString('base64')}` },
      })),
    } : {}),
  }, 240_000);
  const item = json.data?.[0];
  if (!item) throw new Error('OpenRouter /images: no image in the response');
  let bytes, mediaType = item.media_type;
  if (item.b64_json) {
    bytes = Buffer.from(item.b64_json, 'base64');
  } else if (item.url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      const response = await fetch(item.url, { signal: controller.signal });
      if (!response.ok) throw new Error(`could not download the image: ${response.status}`);
      if (Number(response.headers.get('content-length')) > 25_000_000) throw new Error('the image is too large');
      bytes = Buffer.from(await response.arrayBuffer());
      mediaType = mediaType || response.headers.get('content-type');
    } catch (error) {
      throw new Error(error?.name === 'AbortError' ? 'downloading the image timed out' : String(error.message || error));
    } finally {
      clearTimeout(timer);
    }
  } else {
    throw new Error('OpenRouter /images: neither url nor b64_json in the response');
  }
  if (bytes.length > 25_000_000) throw new Error('OpenRouter /images: image is too large');
  if (bytes.length < 1000) throw new Error('OpenRouter /images: image is suspiciously small');
  return { bytes, ext: EXT[mediaType] || sniff(bytes), mediaType: mediaType || 'image/png', cost: Number(json.usage?.cost) || 0 };
}

function sniff(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg';
  if (bytes.slice(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return 'png';
}
