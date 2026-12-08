interface PagesEnv {
  BACKEND_URL?: string;
}

export const onRequest = async (context: { request: Request; env: PagesEnv }): Promise<Response> => {
  const backendBase = (context.env.BACKEND_URL || '').trim().replace(/\/+$/, '');
  if (!backendBase) {
    return new Response(
      JSON.stringify({ error: 'Cloudflare Pages BACKEND_URL environment variable is not configured.' }),
      { status: 502, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const incomingUrl = new URL(context.request.url);
  const targetUrl = `${backendBase}${incomingUrl.pathname}${incomingUrl.search}`;

  const headers = new Headers(context.request.headers);
  headers.delete('host');

  const init: RequestInit = {
    method: context.request.method,
    headers,
    redirect: 'manual',
  };

  if (context.request.method !== 'GET' && context.request.method !== 'HEAD') {
    init.body = context.request.body;
  }

  return fetch(targetUrl, init);
};
