/**
 * Streaming HTML `<head>` parser powered by Bun's built-in `HTMLRewriter` (`lol-html`).
 * Extracts favicon `<link>` tag attributes without buffering full page bodies or
 * constructing a DOM tree, cancelling the response stream as soon as `</head>`,
 * `<body>`, or `MAX_HTML_HEAD_SIZE` is reached.
 */

/**
 * Maximum HTML bytes read when looking for favicon `<link>` tags before
 * cancelling the remaining response stream (e.g., if `</head>` / `<body>` are omitted).
 */
export const MAX_HTML_HEAD_SIZE = 512 * 1024; // 512 KB

export interface HtmlIconLink {
  href: string;
  rel: string;
  sizes?: string;
  type: string;
}

export interface ExtractIconLinksOptions {
  maxBytes?: number;
  signal?: AbortSignal;
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function isValidCodePoint(codePoint: number): boolean {
  return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff;
}

function getAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Decode common HTML entities in attribute values (`HTMLRewriter` preserves raw
 * entity encoding inside `element.getAttribute()`).
 */
export function decodeHtmlEntities(value: string): string {
  if (!value.includes('&')) {
    return value;
  }

  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      return isValidCodePoint(codePoint) ? String.fromCodePoint(codePoint) : match;
    }
    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      return isValidCodePoint(codePoint) ? String.fromCodePoint(codePoint) : match;
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/**
 * Wrap an upstream response body reader in a `highWaterMark: 0` ReadableStream
 * that stops pulling and cancels the upstream as soon as `shouldStop()` becomes
 * true, `maxBytes` are forwarded, or `signal` aborts.
 */
function createBoundedHeadStream(
  upstream: ReadableStreamDefaultReader<Uint8Array>,
  options: {
    maxBytes: number;
    signal?: AbortSignal;
    shouldStop: () => boolean;
    cancelUpstream: (reason?: unknown) => Promise<void>;
    markUpstreamClosed: () => void;
  }
): ReadableStream<Uint8Array> {
  const { maxBytes, signal, shouldStop, cancelUpstream, markUpstreamClosed } = options;
  let totalBytes = 0;
  let streamClosed = false;

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const close = () => {
          if (!streamClosed) {
            streamClosed = true;
            controller.close();
          }
        };
        const fail = (error: unknown) => {
          if (!streamClosed) {
            streamClosed = true;
            controller.error(error);
          }
        };

        try {
          while (!streamClosed) {
            if (signal?.aborted) {
              await cancelUpstream(signal.reason);
              fail(getAbortError(signal));
              return;
            }
            if (shouldStop() || totalBytes >= maxBytes) {
              await cancelUpstream();
              close();
              return;
            }

            const { done, value } = await upstream.read();
            if (streamClosed) return;

            if (signal?.aborted) {
              await cancelUpstream(signal.reason);
              fail(getAbortError(signal));
              return;
            }
            if (done) {
              markUpstreamClosed();
              close();
              return;
            }
            if (!value || value.byteLength === 0) {
              continue;
            }

            const remaining = maxBytes - totalBytes;
            if (value.byteLength >= remaining) {
              totalBytes += remaining;
              controller.enqueue(value.subarray(0, remaining));
              await cancelUpstream();
              close();
              return;
            }

            totalBytes += value.byteLength;
            controller.enqueue(value);
            return;
          }
        } catch (error) {
          await cancelUpstream(error);
          fail(error);
        }
      },
      async cancel(reason) {
        streamClosed = true;
        await cancelUpstream(reason);
      },
    },
    { highWaterMark: 0 }
  );
}

/**
 * Stream an HTML response through `HTMLRewriter` to collect `<link rel="*icon*">`
 * descriptors from the document head, cancelling the remaining response body
 * immediately on `</head>`, `<body>`, or `maxBytes`.
 */
export async function extractIconLinksFromResponse(
  response: Response,
  options: ExtractIconLinksOptions = {}
): Promise<HtmlIconLink[]> {
  const maxBytes = options.maxBytes ?? MAX_HTML_HEAD_SIZE;
  const signal = options.signal;
  const links: HtmlIconLink[] = [];
  let headEnded = false;

  const rewriter = new HTMLRewriter()
    .on('link[rel*="icon" i]', {
      element(element) {
        if (headEnded) return;
        const rawHref = element.getAttribute('href');
        if (!rawHref) return;

        const href = decodeHtmlEntities(rawHref);
        if (!href) return;

        links.push({
          href,
          rel: element.getAttribute('rel') || '',
          sizes: element.getAttribute('sizes') ?? undefined,
          type: element.getAttribute('type') || '',
        });
      },
    })
    .on('head', {
      element(element) {
        element.onEndTag(() => {
          headEnded = true;
        });
      },
    })
    .on('body', {
      element() {
        headEnded = true;
      },
    });

  if (!response.body) {
    if (signal?.aborted) {
      throw getAbortError(signal);
    }
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > 0) {
      const bytes =
        arrayBuffer.byteLength > maxBytes
          ? new Uint8Array(arrayBuffer, 0, maxBytes)
          : new Uint8Array(arrayBuffer);
      rewriter.transform(bytes);
    }
    return links;
  }

  const upstream = response.body.getReader();
  let upstreamClosed = false;

  const cancelUpstream = async (reason?: unknown): Promise<void> => {
    if (upstreamClosed) return;
    upstreamClosed = true;
    await upstream.cancel(reason).catch(() => {});
  };

  const onAbort = (): void => {
    void cancelUpstream(signal?.reason);
  };

  if (signal) {
    if (signal.aborted) {
      await cancelUpstream(signal.reason);
      upstream.releaseLock();
      throw getAbortError(signal);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const boundedStream = createBoundedHeadStream(upstream, {
    maxBytes,
    signal,
    shouldStop: () => headEnded,
    cancelUpstream,
    markUpstreamClosed: () => {
      upstreamClosed = true;
    },
  });

  const transformed = rewriter.transform(new Response(boundedStream));
  const outReader = transformed.body?.getReader();

  try {
    if (outReader) {
      while (true) {
        const { done } = await outReader.read();
        if (done || headEnded) {
          if (!done) {
            await outReader.cancel().catch(() => {});
          }
          break;
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    outReader?.releaseLock();
    await cancelUpstream();
    upstream.releaseLock();
  }

  if (signal?.aborted) {
    throw getAbortError(signal);
  }

  return links;
}
