/**
 * JrxStreamReader SSE contract.
 *
 * The existing instantiation tests never feed the parser. These cover the
 * paths that drop or double-paint a legal answer: chunk reassembly, the
 * one-time gated replace, event-line precedence, and fail-closed HTTP errors.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { JrxStreamReader } from '../../src/JrxStreamReader.js';
import type { JrxStreamHandlers } from '../../src/types/index.js';

const API_KEY = 'jrx_test_stream_key';
const BASE = 'https://stream.jurexio.test';

function sse(events: Array<{ event: string; data: unknown }>): string {
  return events
    .map((entry) => `event: ${entry.event}\ndata: ${JSON.stringify(entry.data)}\n\n`)
    .join('');
}

function streamResponse(parts: string[], status = 200, statusText = 'OK'): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
  return new Response(stream, { status, statusText });
}

function installFetch(response: Response) {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function reader(): JrxStreamReader {
  return new JrxStreamReader(API_KEY, `${BASE}/`);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('JrxStreamReader SSE parsing', () => {
  it('reassembles a split frame, replaces provisional text once, and finishes on the gated buffer', async () => {
    const body = sse([
      { event: 'text_delta', data: { data: { delta: 'Provisional ', provisional: true } } },
      { event: 'text_delta', data: { delta: 'draft', provisional: true } },
      { event: 'text_delta', data: { delta: 'Final', gated: true, provisional: false } },
      { event: 'text_delta', data: { delta: ' answer', gated: true } },
      { event: 'run_finished', data: { traceId: 'trace-1' } },
    ]);
    installFetch(streamResponse([body.slice(0, 40), body.slice(40)]));
    const onTextDelta = vi.fn();

    const result = await reader().streamOrchestrate({ prompt: 'bail' }, { onTextDelta });

    expect(onTextDelta.mock.calls.map((call) => [call[0], call[1], call[2]])).toEqual([
      ['Provisional ', 'Provisional ', { provisional: true, gated: false }],
      ['draft', 'Provisional draft', { provisional: true, gated: false }],
      ['Final', 'Final', { provisional: false, gated: true }],
      [' answer', 'Final answer', { provisional: false, gated: true }],
    ]);
    expect(result).toMatchObject({
      pattern: 'orchestrate',
      traceId: 'trace-1',
      result: 'Final answer',
    });
  });

  it('treats provisional:false as the gated replace even without a gated flag', async () => {
    installFetch(streamResponse([
      sse([
        { event: 'text_delta', data: { delta: 'old', provisional: true } },
        { event: 'text_delta', data: { delta: 'new', provisional: false } },
        { event: 'run_completed', data: {} },
      ]),
    ]));
    const onTextDelta = vi.fn();

    const result = await reader().streamOrchestrate({}, { onTextDelta });

    expect(onTextDelta.mock.calls[1][1]).toBe('new');
    expect(onTextDelta.mock.calls[1][2]).toEqual({ provisional: false, gated: true });
    expect(result.result).toBe('new');
  });

  it('adopts the accumulated field when the gated delta is empty', async () => {
    installFetch(streamResponse([
      sse([
        { event: 'text_delta', data: { delta: 'old', provisional: true } },
        { event: 'text_delta', data: { delta: '', gated: true, accumulated: 'authoritative' } },
        { event: 'run_finished', data: {} },
      ]),
    ]));
    const onTextDelta = vi.fn();

    const result = await reader().streamOrchestrate({}, { onTextDelta });

    expect(onTextDelta.mock.calls[1]).toEqual([
      '',
      'authoritative',
      { provisional: false, gated: true },
    ]);
    expect(result.result).toBe('authoritative');
  });

  it('lets the SSE event line override a conflicting JSON type', async () => {
    installFetch(streamResponse([
      sse([
        {
          event: 'run_finished',
          data: { type: 'text_delta', delta: 'should-not-append', provisional: true, traceId: 'trace-9' },
        },
      ]),
    ]));
    const onTextDelta = vi.fn();
    const onComplete = vi.fn();

    const result = await reader().streamOrchestrate({}, { onTextDelta, onComplete });

    expect(onTextDelta).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ pattern: 'orchestrate', traceId: 'trace-9', result: '' });
  });

  it('skips a malformed data line and still delivers the next event', async () => {
    const body = [
      'event: text_delta',
      'data: {not json}',
      '',
      'event: text_delta',
      'data: {"delta":"ok","provisional":true}',
      '',
      'event: run_finished',
      'data: {}',
      '',
      '',
    ].join('\n');
    installFetch(streamResponse([body]));
    const onTextDelta = vi.fn();

    const result = await reader().streamOrchestrate({}, { onTextDelta });

    expect(onTextDelta).toHaveBeenCalledTimes(1);
    expect(onTextDelta.mock.calls[0][0]).toBe('ok');
    expect(result.result).toBe('ok');
  });

  it('rejects once on a stream error and ignores a later completion', async () => {
    installFetch(streamResponse([
      sse([
        { event: 'text_delta', data: { delta: 'partial', provisional: true } },
        { event: 'error', data: { error: { message: 'quota exceeded' }, traceId: 'trace-err' } },
        { event: 'run_finished', data: { result: { pattern: 'orchestrate', traceId: 'late', result: 'late' } } },
      ]),
    ]));
    const onError = vi.fn();
    const onComplete = vi.fn();

    await expect(reader().streamOrchestrate({}, { onError, onComplete })).rejects.toThrow('quota exceeded');

    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatchObject({
      code: 'STREAM_ERROR',
      message: 'quota exceeded',
      status: 500,
      traceId: 'trace-err',
    });
  });

  it('rejects a non-OK stream response before reading events', async () => {
    const fetchMock = installFetch(new Response('no', { status: 401, statusText: 'Unauthorized' }));
    const onTextDelta = vi.fn();
    const onError = vi.fn();

    await expect(reader().streamOrchestrate({ prompt: 'bail' }, { onTextDelta, onError })).rejects.toThrow(
      'Stream request failed: 401 Unauthorized',
    );

    expect(onTextDelta).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith({
      code: 'FETCH_ERROR',
      message: 'Stream request failed: 401 Unauthorized',
      status: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('lowercases the pattern URL, sends the bearer key, and maps agent: tool calls', async () => {
    const fetchMock = installFetch(streamResponse([
      sse([
        { event: 'agent_selected', data: { agentName: 'Bail Agent' } },
        { event: 'tool_call', data: { tool: 'agent:research', input: { q: 'bail' } } },
        { event: 'tool_call', data: { tool: 'search', input: { q: 'statute' } } },
        { event: 'run_finished', data: { result: { pattern: 'react', traceId: 't', result: 'done' } } },
      ]),
    ]));
    const handlers: JrxStreamHandlers = {
      onAgentSelected: vi.fn(),
      onToolCall: vi.fn(),
    };

    const result = await reader().streamPattern('ReAct', { task: 'bail' }, handlers);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/jrx/stream/react`);
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ task: 'bail' }));
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(headers.Accept).toBe('text/event-stream');
    expect(handlers.onAgentSelected).toHaveBeenNthCalledWith(1, 'Bail Agent', expect.objectContaining({
      type: 'agent_selected',
      agentName: 'Bail Agent',
    }));
    expect(handlers.onAgentSelected).toHaveBeenNthCalledWith(2, 'research', expect.objectContaining({
      type: 'tool_call',
    }));
    expect(handlers.onToolCall).toHaveBeenNthCalledWith(1, 'agent:research', { q: 'bail' });
    expect(handlers.onToolCall).toHaveBeenNthCalledWith(2, 'search', { q: 'statute' });
    expect(result).toMatchObject({ pattern: 'react', traceId: 't', result: 'done' });
  });
});
