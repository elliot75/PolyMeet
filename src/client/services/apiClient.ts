import { usageTitle } from '../../shared/protocol';
import { workspaceFetch } from './workspaceSession';
import type { UsageMetric } from '../../shared/types';
import { headers, model, type Settings } from './settings';
export async function streamText(
  settings: Settings,
  operation: 'minutes' | 'translate',
  params: Record<string, string>,
  onText: (text: string) => void,
  signal: AbortSignal,
  onUsage?: (usage: UsageMetric) => void,
) {
  const response = await workspaceFetch(`/api/${operation}/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers(settings) },
    body: JSON.stringify({
      provider: settings.provider,
      model: model(settings),
      ...params,
      meetingTitle: usageTitle(params.meetingTitle),
    }),
    signal,
  });
  if (!response.ok || !response.body) {
    const result = await response.json().catch(() => ({}));
    if (result.error === 'unauthenticated') {
      throw new Error('登入階段已過期，請重新登入。');
    }
    if (result.error === 'missing_api_key') {
      throw new Error('請先設定 API 金鑰，或在伺服器設定金鑰。');
    }
    if (result.error === 'request_too_large' || response.status === 413) {
      throw new Error('送出的內容過長，請精簡筆記或分段處理。');
    }
    if (result.error === 'invalid_request' || response.status === 400) {
      throw new Error('請求參數無效，請檢查模型 ID 與語言設定。');
    }
    throw new Error('無法連線至服務，請確認後端已啟動。');
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '',
    doneEvent = false;
  let finalText: string | undefined;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += chunk.value;
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r(?!$)/g, '\n');
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = frame
          .split('\n')
          .find((line) => line.startsWith('event:'))
          ?.slice(6)
          .trim();
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (event === 'done' || event === 'error') {
          if (data) {
            try {
              const parsed = JSON.parse(data);
              if (typeof parsed?.finalText === 'string') finalText = parsed.finalText;
              if (parsed?.usage) onUsage?.(parsed.usage as UsageMetric);
            } catch {
              // Ignore malformed usage payload on completion.
            }
          }
          if (event === 'error') throw new Error('AI 服務無法完成請求，請檢查金鑰及模型設定。');
          doneEvent = true;
        }
        if (event === 'delta') {
          const parsed = JSON.parse(data);
          if (typeof parsed?.text === 'string') onText(parsed.text);
        }
      }
    }
    if (!doneEvent) throw new Error('連線中斷，請重試。');
    return finalText;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
