import './test-home';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COLAB_IMAGE_PLACEHOLDER,
  COLAB_THINKING_BUDGET_MESSAGE,
  createColabAiGatewayServer,
  appendSystemInstruction,
  stripImagesFromRequestBody,
  toAnthropicContextError,
} from './gateway';

const IMAGE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };

describe('stripImagesFromRequestBody', () => {
  it('replaces Anthropic image blocks, including ones inside tool results', () => {
    const body = {
      model: 'deepseek-v4-flash',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'bak' }, IMAGE] },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: [IMAGE] }],
        },
        { role: 'assistant', content: 'düz metin' },
      ],
    };
    const result = stripImagesFromRequestBody(body);
    expect(result.removed).toBe(2);
    const out = result.body as typeof body;
    expect(out.messages[0]?.content).toEqual([
      { type: 'text', text: 'bak' },
      { type: 'text', text: COLAB_IMAGE_PLACEHOLDER },
    ]);
    expect(out.messages[1]?.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 't1',
        content: [{ type: 'text', text: COLAB_IMAGE_PLACEHOLDER }],
      },
    ]);
    expect(out.messages[2]?.content).toBe('düz metin');
    // Asıl gövde değişmez.
    expect(body.messages[0]?.content[1]).toBe(IMAGE);
  });

  it('replaces OpenAI image_url parts and leaves image-free bodies untouched', () => {
    const openai = {
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:x' } }] }],
    };
    expect(stripImagesFromRequestBody(openai).removed).toBe(1);
    const plain = { messages: [{ role: 'user', content: [{ type: 'text', text: 'selam' }] }] };
    const result = stripImagesFromRequestBody(plain);
    expect(result.removed).toBe(0);
    expect(result.body).toBe(plain);
  });
});

const LLAMA_CONTEXT_ERROR = JSON.stringify({
  error: {
    code: 400,
    message:
      'request (131230 tokens) exceeds the available context size (131072 tokens), try increasing it',
    type: 'exceed_context_size_error',
    n_prompt_tokens: 131230,
    n_ctx: 131072,
  },
});

describe('toAnthropicContextError', () => {
  it('turns the llama-server context overflow into the Anthropic prompt-too-long error', () => {
    const out = JSON.parse(toAnthropicContextError(LLAMA_CONTEXT_ERROR) ?? 'null');
    expect(out).toEqual({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'prompt is too long: 131230 tokens > 131072 maximum',
      },
    });
  });

  it('leaves other errors alone', () => {
    expect(
      toAnthropicContextError('{"error":{"message":"bad","type":"invalid_request_error"}}')
    ).toBeNull();
    expect(toAnthropicContextError('not json')).toBeNull();
  });
});

describe('appendSystemInstruction', () => {
  const RULE = 'English only.';
  it('appends to an Anthropic system string or block list, or creates one', () => {
    expect(appendSystemInstruction({ system: 'base', messages: [] }, RULE, true).system).toBe(
      'base\n\nEnglish only.'
    );
    expect(
      appendSystemInstruction(
        { system: [{ type: 'text', text: 'base' }], messages: [] },
        RULE,
        true
      ).system
    ).toEqual([
      { type: 'text', text: 'base' },
      { type: 'text', text: RULE },
    ]);
    expect(appendSystemInstruction({ messages: [] }, RULE, true).system).toBe(RULE);
  });

  it('appends to the OpenAI system message or adds one first', () => {
    const withSystem = appendSystemInstruction(
      {
        messages: [
          { role: 'system', content: 'base' },
          { role: 'user', content: 'hi' },
        ],
      },
      RULE,
      false
    );
    expect(withSystem.messages).toEqual([
      { role: 'system', content: 'base\n\nEnglish only.' },
      { role: 'user', content: 'hi' },
    ]);
    const without = appendSystemInstruction(
      { messages: [{ role: 'user', content: 'hi' }] },
      RULE,
      false
    );
    expect(without.messages).toEqual([
      { role: 'system', content: RULE },
      { role: 'user', content: 'hi' },
    ]);
  });
});

describe('createColabAiGatewayServer', () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
  });

  async function listen(server: http.Server): Promise<number> {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    return (server.address() as AddressInfo).port;
  }

  async function startPair(strip: boolean) {
    const received: string[] = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: one\n\n');
        res.end('data: two\n\n');
      });
    });
    const upstreamPort = await listen(upstream);
    const gatewayPort = await listen(
      createColabAiGatewayServer({ upstreamPort, shouldStripImages: () => strip })
    );
    return { received, gatewayPort };
  }

  const request = {
    model: 'deepseek-v4-flash',
    messages: [{ role: 'user', content: [IMAGE, { type: 'text', text: 'devam' }] }],
  };

  it('strips images before forwarding and streams the upstream response back', async () => {
    const { received, gatewayPort } = await startPair(true);
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('data: one\n\ndata: two\n\n');
    const forwarded = JSON.parse(received[0] ?? '{}') as typeof request;
    expect(forwarded.messages[0]?.content[0]).toEqual({
      type: 'text',
      text: COLAB_IMAGE_PLACEHOLDER,
    });
    expect(forwarded.messages[0]?.content[1]).toEqual({ type: 'text', text: 'devam' });
  });

  it('forwards the body unchanged when the model can read images', async () => {
    const { received, gatewayPort } = await startPair(false);
    const body = JSON.stringify(request);
    await (
      await fetch(`http://127.0.0.1:${gatewayPort}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
    ).text();
    expect(received[0]).toBe(body);
  });

  it('adds per-request fields such as the LoRA edition', async () => {
    const received: string[] = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        res.end('{}');
      });
    });
    const upstreamPort = await listen(upstream);
    const gatewayPort = await listen(
      createColabAiGatewayServer({
        upstreamPort,
        shouldStripImages: () => false,
        extraFields: (model) => ({ lora: [{ id: 0, scale: model === 'unc' ? 1 : 0 }] }),
      })
    );
    await (
      await fetch(`http://127.0.0.1:${gatewayPort}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'unc', messages: [{ role: 'user', content: 'hi' }] }),
      })
    ).text();
    // llama-server /v1/messages gövdesinde yalnız extra_params içindeki llama.cpp ayarlarını okur.
    expect(JSON.parse(received[0] ?? '{}').extra_params.lora).toEqual([{ id: 0, scale: 1 }]);
  });

  async function captureUpstream() {
    const received: string[] = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        res.end('{}');
      });
    });
    return { received, upstreamPort: await listen(upstream) };
  }

  it('caps the thinking budget, keeping a smaller client budget', async () => {
    const { received, upstreamPort } = await captureUpstream();
    const gatewayPort = await listen(
      createColabAiGatewayServer({
        upstreamPort,
        shouldStripImages: () => false,
        maxThinkingTokens: () => 2048,
      })
    );
    const post = (path: string, body: unknown) =>
      fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.text());
    const messages = [{ role: 'user', content: 'selam' }];
    await post('/v1/messages?beta=true', {
      model: 'm',
      messages,
      thinking: { type: 'enabled', budget_tokens: 31999 },
    });
    await post('/v1/messages', {
      model: 'm',
      messages,
      thinking: { type: 'enabled', budget_tokens: 500 },
    });
    await post('/v1/messages', { model: 'm', messages });
    await post('/v1/chat/completions', { model: 'm', messages });
    await post('/v1/messages', { model: 'm', messages, thinking: { type: 'disabled' } });

    const [big, small, none, openai, disabled] = received.map((r) => JSON.parse(r));
    expect(big.thinking.budget_tokens).toBe(2048);
    expect(big.extra_params.thinking_budget_tokens).toBe(2048);
    expect(big.extra_params.reasoning_budget_message).toBe(COLAB_THINKING_BUDGET_MESSAGE);
    expect(small.extra_params.thinking_budget_tokens).toBe(500);
    expect(none.extra_params.thinking_budget_tokens).toBe(2048);
    expect(openai.thinking_budget_tokens).toBe(2048);
    expect(disabled.extra_params).toBeUndefined();
  });

  it('recovers a stopped engine once and retries the request', async () => {
    const closed = http.createServer();
    const deadPort = await listen(closed);
    await new Promise((r) => closed.close(() => r(null)));
    servers.splice(servers.indexOf(closed), 1);

    let recoverCalls = 0;
    let revived: http.Server | null = null;
    const gatewayPort = await listen(
      createColabAiGatewayServer({
        upstreamPort: deadPort,
        shouldStripImages: () => false,
        recover: async () => {
          recoverCalls += 1;
          // Motor aynı porttan geri gelir.
          revived = http.createServer((_req, res) => res.end('geri geldi'));
          servers.push(revived);
          await new Promise<void>((resolve) =>
            revived!.listen(deadPort, '127.0.0.1', () => resolve())
          );
          return true;
        },
      })
    );
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('geri geldi');
    expect(recoverCalls).toBe(1);
  });

  it('answers 502 when recovery fails', async () => {
    const closed = http.createServer();
    const deadPort = await listen(closed);
    await new Promise((r) => closed.close(() => r(null)));
    servers.splice(servers.indexOf(closed), 1);
    const gatewayPort = await listen(
      createColabAiGatewayServer({
        upstreamPort: deadPort,
        shouldStripImages: () => false,
        recover: async () => false,
      })
    );
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/health`);
    expect(res.status).toBe(502);
  });

  it('answers with an Anthropic-style error when the tunnel is down', async () => {
    const closed = http.createServer();
    const deadPort = await listen(closed);
    await new Promise((r) => closed.close(() => r(null)));
    servers.splice(servers.indexOf(closed), 1);
    const gatewayPort = await listen(
      createColabAiGatewayServer({ upstreamPort: deadPort, shouldStripImages: () => true })
    );
    const res = await fetch(`http://127.0.0.1:${gatewayPort}/health`);
    expect(res.status).toBe(502);
    const json = (await res.json()) as { type: string };
    expect(json.type).toBe('error');
  });

  it('rewrites context overflow on /v1/messages but passes other 400s through', async () => {
    const upstreamPort = await listen(
      http.createServer((req, res) => {
        const body =
          req.headers['x-case'] === 'ctx' ? LLAMA_CONTEXT_ERROR : '{"error":{"message":"baska"}}';
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(body);
      })
    );
    const gatewayPort = await listen(
      createColabAiGatewayServer({ upstreamPort, shouldStripImages: () => false })
    );
    const call = (path: string, kind: string) =>
      fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-case': kind },
        body: JSON.stringify({
          model: 'm',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
    const ctx = await call('/v1/messages', 'ctx');
    expect(ctx.status).toBe(400);
    expect(((await ctx.json()) as { error: { message: string } }).error.message).toBe(
      'prompt is too long: 131230 tokens > 131072 maximum'
    );
    const other = await call('/v1/messages', 'other');
    expect(other.status).toBe(400);
    expect(await other.text()).toBe('{"error":{"message":"baska"}}');
    // OpenAI yolunda Anthropic biçimine çevrilmez.
    const openai = await call('/v1/chat/completions', 'ctx');
    expect(openai.status).toBe(400);
    expect(await openai.text()).toBe(LLAMA_CONTEXT_ERROR);
  });

  it('caps max_tokens via maxOutputTokens while keeping smaller client limits', async () => {
    const { received, upstreamPort } = await captureUpstream();
    const gatewayPort = await listen(
      createColabAiGatewayServer({
        upstreamPort,
        shouldStripImages: () => false,
        maxThinkingTokens: (_model, body) => (JSON.stringify(body).includes('compact') ? 256 : 768),
        maxOutputTokens: (_model, body) => (JSON.stringify(body).includes('compact') ? 3072 : null),
      })
    );
    const post = (body: unknown) =>
      fetch(`http://127.0.0.1:${gatewayPort}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.text());

    await post({
      model: 'ds',
      max_tokens: 64000,
      messages: [{ role: 'user', content: 'compact summary' }],
    });
    await post({
      model: 'ds',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'compact small' }],
    });
    await post({
      model: 'ds',
      max_tokens: 64000,
      messages: [{ role: 'user', content: 'normal coding task' }],
    });

    const [compactBig, compactSmall, normal] = received.map((r) => JSON.parse(r));
    expect(compactBig.max_tokens).toBe(3072);
    expect(compactBig.extra_params.thinking_budget_tokens).toBe(256);
    expect(compactSmall.max_tokens).toBe(1024);
    expect(normal.max_tokens).toBe(64000);
    expect(normal.extra_params.thinking_budget_tokens).toBe(768);
  });

  it('adds the system instruction only when the option returns one', async () => {
    const received: string[] = [];
    const upstreamPort = await listen(
      http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        received.push(Buffer.concat(chunks).toString('utf8'));
        res.end('{}');
      })
    );
    const gatewayPort = await listen(
      createColabAiGatewayServer({
        upstreamPort,
        shouldStripImages: () => false,
        systemInstruction: (model) => (model === 'ds' ? 'English only.' : null),
      })
    );
    const post = (model: string) =>
      fetch(`http://127.0.0.1:${gatewayPort}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          system: 'base',
          messages: [{ role: 'user', content: 'selam' }],
        }),
      });
    await post('ds');
    await post('qwen');
    const [ds, qwen] = received.map((r) => JSON.parse(r));
    expect(ds.system).toBe('base\n\nEnglish only.');
    expect(qwen.system).toBe('base');
  });
});
