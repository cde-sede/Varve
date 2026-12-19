export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export function makeApi(user) {
  const headers = (extra = {}) => ({ 'x-user-id': user.uid, 'x-user-name': encodeURIComponent(user.name), ...extra });

  async function call(method, url, body, contentType = 'application/json') {
    const init = { method, headers: headers() };
    if (body !== undefined) {
      init.headers['content-type'] = contentType;
      init.body = contentType === 'application/json' ? JSON.stringify(body) : body;
    }
    const res = await fetch(url, init).catch(() => {
      throw new ApiError('Could not reach the server. Check that it is running.', 0);
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(data.error || `Request failed (${res.status}).`, res.status, data);
    return data;
  }

  const t = (slug) => `/api/t/${encodeURIComponent(slug)}`;
  return {
    timelines: () => call('GET', '/api/timelines'),
    createTimeline: (body) => call('POST', '/api/timelines', body),
    meta: (slug) => call('GET', t(slug)),
    patchTimeline: (slug, body) => call('PATCH', t(slug), body),
    tile: (slug, z, i) => call('GET', `${t(slug)}/tile?z=${z}&i=${i}`),
    overview: (slug, bins = 400) => call('GET', `${t(slug)}/overview?bins=${bins}`),
    search: (slug, q) => call('GET', `${t(slug)}/search?q=${encodeURIComponent(q)}`),
    activity: (slug) => call('GET', `${t(slug)}/activity`),
    entry: (slug, id) => call('GET', `${t(slug)}/entries/${id}`),
    createEntry: (slug, body) => call('POST', `${t(slug)}/entries`, body),
    updateEntry: (slug, id, body) => call('PUT', `${t(slug)}/entries/${id}`, body),
    deleteEntry: (slug, id) => call('DELETE', `${t(slug)}/entries/${id}`),
    importEntries: (slug, text, type) => call('POST', `${t(slug)}/import`, text, type),
    viewport: (slug, t0, t1) => call('POST', `${t(slug)}/viewport`, { t0, t1 }),
    events: (slug) => new EventSource(`${t(slug)}/events?${new URLSearchParams({ uid: user.uid, name: user.name, color: user.color })}`),
  };
}
