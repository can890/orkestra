import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COLAB_IMAGE_PLACEHOLDER,
  createColabAiGatewayServer,
  stripImagesFromRequestBody,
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
      { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: COLAB_IMAGE_PLACEHOLDER }] },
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
    expect(forwarded.messages[0]?.content[0]).toEqual({ type: 'text', text: COLAB_IMAGE_PLACEHOLDER });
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
    expect(JSON.parse(received[0] ?? '{}').lora).toEqual([{ id: 0, scale: 1 }]);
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
});
