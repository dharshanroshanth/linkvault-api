import http from 'k6/http';
import { check } from 'k6';

export const options = {
  vus: 20,
  duration: '10s',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<200'],
  },
};

const BASE = __ENV.BASE_URL || 'http://127.0.0.1:3000';

export default function () {
  const create = http.post(
    `${BASE}/links`,
    JSON.stringify({ url: 'https://example.com/k6-load' }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  check(create, { 'created 201': (r) => r.status === 201 });

  const code = create.json('code');
  if (code) {
    const redir = http.get(`${BASE}/${code}`, { redirects: 0 });
    check(redir, { 'redirect 302': (r) => r.status === 302 });

    const stats = http.get(`${BASE}/links/${code}/stats`);
    check(stats, { 'stats 200': (r) => r.status === 200 && r.json('clickCount') === 1 });
  }
}
