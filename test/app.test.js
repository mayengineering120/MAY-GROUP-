// End-to-end tests: boots the app against a throwaway database and drives it over HTTP.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'may-test-'));
process.env.DATA_DIR = tmp;
process.env.UPLOAD_DIR = path.join(tmp, 'uploads');
process.env.SESSION_SECRET = 'test-secret';
process.env.MAIL_TRANSPORT = 'json';

const app = require('../server');
let server;
let base;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Minimal browser: keeps cookies and extracts CSRF tokens from pages. */
function browser() {
  let cookie = '';
  async function req(url, opts = {}) {
    const res = await fetch(base + url, { redirect: 'manual', ...opts, headers: { ...(opts.headers || {}), cookie } });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const body = await res.text();
    return { status: res.status, location: res.headers.get('location'), body };
  }
  return {
    get: (url) => req(url),
    async csrf(url) {
      const page = await req(url);
      return page.body.match(/name="_csrf" value="([^"]+)"/)[1];
    },
    post(url, fields) {
      const body = fields instanceof FormData ? fields : new URLSearchParams(fields);
      return req(url, { method: 'POST', body });
    },
  };
}

const admin = browser();
const staff = browser();
const visitor = browser();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('first run redirects to setup and creates an admin', async () => {
  const login = await admin.get('/staff/login');
  assert.strictEqual(login.location, '/staff/setup');
  const _csrf = await admin.csrf('/staff/setup');
  const res = await admin.post('/staff/setup', {
    _csrf, name: 'Ada Admin', email: 'ada@example.com', password: 'correct-horse-1', password_confirm: 'correct-horse-1',
  });
  assert.strictEqual(res.status, 302);
  assert.strictEqual((await admin.get('/staff')).status, 200);
  // Setup is closed once an account exists.
  assert.strictEqual((await visitor.get('/staff/setup')).location, '/staff/login');
});

test('default company details show the CEO, phone numbers and opening hours', async () => {
  const about = await visitor.get('/about');
  assert.match(about.body, /Ghalib Darwish/);
  for (const n of ['+971 50 7378304', '+971 7865596', '+92 332 7378305']) assert.ok(about.body.includes(n), n);
  assert.match(about.body, /href="tel:\+923327378305"/);
  assert.match(about.body, /href="tel:\+971507378304"/);
  assert.match(about.body, /7:00 AM – 6:00 PM/);
  assert.match(about.body, /Friday &amp; Saturday: Closed/);
  assert.match(about.body, /href="https:\/\/wa\.me\/971507378304\?text=Hello%20MAY%20Group/, 'floating WhatsApp button');
  assert.match(about.body, /href="https:\/\/wa\.me\/971507378304" target="_blank"/, 'WhatsApp in contact details');
});

test('posts without a CSRF token are rejected', async () => {
  const res = await admin.post('/staff/company', { company_name: 'Hacked' });
  assert.strictEqual(res.status, 403);
});

test('admin edits company details shown on the public site', async () => {
  const _csrf = await admin.csrf('/staff/company');
  await admin.post('/staff/company', {
    _csrf, company_name: 'MAY Group', tagline: 'Built to last', about: 'We sell machines.', services: 'Sales',
    phone: '+971 4 000 0000', email: 'info@may.example', notify_email: 'sales@may.example, boss@may.example',
    address: '1 Yard Lane', hours: '9-5', default_currency: 'AED', registration: '',
  });
  const about = await visitor.get('/about');
  assert.match(about.body, /We sell machines\./);
  assert.match(about.body, /info@may\.example/);
});

test('admin creates a staff account; staff can log in but not access admin pages', async () => {
  const _csrf = await admin.csrf('/staff/users');
  const res = await admin.post('/staff/users', { _csrf, name: 'Sam Staff', email: 'sam@example.com', password: 'staff-pass-123', role: 'staff' });
  assert.strictEqual(res.status, 302);

  const bad = await staff.post('/staff/login', { _csrf: await staff.csrf('/staff/login'), email: 'sam@example.com', password: 'wrong' });
  assert.strictEqual(bad.status, 401);
  const ok = await staff.post('/staff/login', { _csrf: await staff.csrf('/staff/login'), email: 'sam@example.com', password: 'staff-pass-123' });
  assert.strictEqual(ok.location, '/staff');
  assert.strictEqual((await staff.get('/staff/users')).status, 403);
  assert.strictEqual((await staff.get('/staff/company')).status, 403);
});

let machineId;
test('staff adds machinery with a photo; it appears publicly, escaped', async () => {
  const fd = new FormData();
  fd.append('_csrf', await staff.csrf('/staff/machinery/new'));
  fd.append('title', 'CAT 320 <script>alert(1)</script>');
  fd.append('category', 'Excavators');
  fd.append('status', 'available');
  fd.append('price', '45,000');
  fd.append('price_currency', 'USD');
  fd.append('year', '2019');
  fd.append('hours', '5200');
  fd.append('internal_notes', 'Bought for 30k - secret');
  fd.append('published', '1');
  fd.append('photos', new Blob([PNG], { type: 'image/png' }), 'digger.png');
  const res = await staff.post('/staff/machinery', fd);
  assert.strictEqual(res.status, 302);
  machineId = Number(res.location.match(/\/(\d+)\/edit/)[1]);

  const list = await visitor.get('/machinery');
  assert.match(list.body, /CAT 320 &lt;script&gt;/);
  assert.doesNotMatch(list.body, /<script>alert/);
  assert.match(list.body, /US\$ 45,000/);
  assert.match(list.body, /≈ AED 165,263/); // 45,000 × 3.6725 peg
  const img = list.body.match(/\/uploads\/([\w-]+\.png)/)[1];
  assert.strictEqual((await visitor.get(`/uploads/${img}`)).status, 200);

  const detail = await visitor.get('/machinery/cat-320-script-alert-1-script');
  assert.strictEqual(detail.status, 200);
  assert.doesNotMatch(detail.body, /secret/, 'internal notes must never be public');
});

test('rejects non-image uploads', async () => {
  const fd = new FormData();
  fd.append('_csrf', await staff.csrf('/staff/machinery/new'));
  fd.append('title', 'Bad upload');
  fd.append('photos', new Blob(['<html>'], { type: 'text/html' }), 'x.html');
  const res = await staff.post('/staff/machinery', fd);
  assert.strictEqual(res.status, 400);
});

test('marking as sold moves it to the Sold filter', async () => {
  const _csrf = await staff.csrf('/staff/machinery');
  await staff.post(`/staff/machinery/${machineId}/status`, { _csrf, status: 'sold' });
  const available = await visitor.get('/machinery');
  assert.doesNotMatch(available.body, /CAT 320/);
  const sold = await visitor.get('/machinery?status=sold');
  assert.match(sold.body, /CAT 320/);
  assert.match(sold.body, /badge-sold/);
});

test('machinery for rent shows on Rentals with rates, and can be marked on rent', async () => {
  const fd = new FormData();
  fd.append('_csrf', await staff.csrf('/staff/machinery/new'));
  fd.append('title', 'Liebherr Mobile Crane');
  fd.append('offer_type', 'rent');
  fd.append('price_currency', 'AED');
  fd.append('rent_day', '1500');
  fd.append('rent_month', '30000');
  fd.append('published', '1');
  const res = await staff.post('/staff/machinery', fd);
  const id = Number(res.location.match(/\/(\d+)\/edit/)[1]);

  const rentals = await visitor.get('/rentals');
  assert.match(rentals.body, /Liebherr Mobile Crane/);
  assert.match(rentals.body, /AED 1,500<\/strong> \/ day/);
  assert.doesNotMatch((await visitor.get('/machinery')).body, /Liebherr/, 'rent-only machines are not in For sale');
  const detail = await visitor.get('/machinery/liebherr-mobile-crane');
  assert.match(detail.body, /Per month/);
  assert.match(detail.body, /AED 30,000/);
  assert.match(detail.body, /≈ US\$ 8,169/);
  assert.match(detail.body, /I&#39;d like to hire/);
  // WhatsApp message is pre-filled with the machine and a link to it.
  const wa = decodeURIComponent(detail.body.match(/class="btn btn-whatsapp" href="https:\/\/wa\.me\/971507378304\?text=([^"]+)"/)[1]);
  assert.match(wa, /interested in hiring &#34;Liebherr Mobile Crane&#34;|interested in hiring "Liebherr Mobile Crane"/);
  assert.match(wa, /\/machinery\/liebherr-mobile-crane$/);

  const _csrf = await staff.csrf('/staff/machinery');
  await staff.post(`/staff/machinery/${id}/status`, { _csrf, status: 'on_rent' });
  const after = await visitor.get('/rentals');
  assert.match(after.body, /Liebherr Mobile Crane/, 'machines out on hire stay listed');
  assert.match(after.body, /badge-on_rent/);
});

test('real estate: properties for sale and rent, with property details', async () => {
  const fd = new FormData();
  fd.append('_csrf', await staff.csrf('/staff/real-estate/new'));
  fd.append('title', '2 Bedroom Apartment Al Nahda');
  fd.append('category', 'Apartment');
  fd.append('offer_type', 'rent');
  fd.append('price_currency', 'AED');
  fd.append('rent_year', '85000');
  fd.append('rent_month', '7500');
  fd.append('bedrooms', '2');
  fd.append('bathrooms', '3');
  fd.append('area', '1250');
  fd.append('location', 'Dubai');
  fd.append('published', '1');
  const res = await staff.post('/staff/real-estate', fd);
  assert.strictEqual(res.status, 302);
  const id = Number(res.location.match(/\/(\d+)\/edit/)[1]);

  const forRent = await visitor.get('/real-estate?status=rent');
  assert.match(forRent.body, /2 Bedroom Apartment Al Nahda/);
  assert.match(forRent.body, /Apartment · 2 bed · 3 bath · 1,250 sq ft · Dubai/);
  assert.match(forRent.body, /AED 7,500<\/strong> \/ month/);
  assert.doesNotMatch((await visitor.get('/real-estate')).body, /Al Nahda/, 'rent-only property is not under For sale');
  assert.doesNotMatch((await visitor.get('/machinery?status=all')).body, /Al Nahda/, 'properties are not machinery');

  const detail = await visitor.get('/real-estate/2-bedroom-apartment-al-nahda');
  assert.match(detail.body, /Per year/);
  assert.match(detail.body, /AED 85,000/);
  assert.match(detail.body, /Enquire about renting/);
  assert.match(detail.body, /I&#39;d like to rent/);
  assert.match((await visitor.get('/sitemap.xml')).body, /\/real-estate\/2-bedroom-apartment-al-nahda</);
  assert.match((await visitor.get('/')).body, /Real estate/);

  const _csrf = await staff.csrf('/staff/real-estate');
  await staff.post(`/staff/real-estate/${id}/status`, { _csrf, status: 'rented' });
  const rented = await visitor.get('/real-estate?status=sold');
  assert.match(rented.body, /Al Nahda/);
  assert.match(rented.body, /badge-rented/);
});

test('rental rates can be hidden as "on request" while staff still see them', async () => {
  const fd = new FormData();
  fd.append('_csrf', await staff.csrf('/staff/real-estate/new'));
  fd.append('title', 'Office Business Bay');
  fd.append('offer_type', 'rent');
  fd.append('rent_year', '123456');
  fd.append('rent_on_request', '1');
  fd.append('published', '1');
  const res = await staff.post('/staff/real-estate', fd);
  const id = Number(res.location.match(/\/(\d+)\/edit/)[1]);
  for (const page of ['/real-estate?status=rent', '/real-estate/office-business-bay']) {
    const body = (await visitor.get(page)).body;
    assert.match(body, /Rental rates on request/, page);
    assert.doesNotMatch(body, /123,456|123456/, `${page} must not leak the hidden rate`);
  }
  assert.match((await staff.get('/staff/real-estate')).body, /AED 123,456\/year <span class="muted">\(shown as on request\)/);
  assert.match((await staff.get(`/staff/real-estate/${id}/edit`)).body, /name="rent_year" inputmode="decimal" value="123456"/);
});

test('drafts are hidden from the public', async () => {
  const fd = new FormData();
  fd.append('_csrf', await staff.csrf('/staff/projects/new'));
  fd.append('title', 'Secret Riverside Project');
  fd.append('status', 'completed');
  const res = await staff.post('/staff/projects', fd);
  assert.strictEqual(res.status, 302);
  assert.doesNotMatch((await visitor.get('/projects?status=all')).body, /Secret Riverside/);
  assert.strictEqual((await visitor.get('/projects/secret-riverside-project')).status, 404);
  assert.strictEqual((await staff.get('/projects/secret-riverside-project')).status, 200);
});

test('visitor enquiries reach the staff inbox', async () => {
  const _csrf = await visitor.csrf('/contact');
  const res = await visitor.post('/contact', { _csrf, name: 'Bob Buyer', email: 'bob@example.com', message: 'Do you have dumpers?' });
  assert.strictEqual(res.status, 302);
  const inbox = await staff.get('/staff/enquiries');
  // ...and are emailed to the company's notification addresses, with Reply-To set to the customer.
  const mailer = require('../src/mailer');
  for (let i = 0; i < 50 && !mailer.outbox.length; i++) await new Promise((r) => setTimeout(r, 20));
  const mail = mailer.outbox.at(-1);
  assert.deepStrictEqual(mail.to.map((t) => t.address), ['sales@may.example', 'boss@may.example']);
  assert.strictEqual(mail.replyTo[0].address, 'bob@example.com');
  assert.match(mail.subject, /Bob Buyer/);
  assert.match(mail.text, /Do you have dumpers\?/);
  assert.match(inbox.body, /Bob Buyer/);
  assert.match(inbox.body, /Do you have dumpers\?/);
});

test('search engines get robots.txt, a sitemap of public pages, and no staff pages', async () => {
  const robots = await visitor.get('/robots.txt');
  assert.match(robots.body, /Disallow: \/staff/);
  assert.match(robots.body, /Sitemap: http:\/\/127\.0\.0\.1:\d+\/sitemap\.xml/);
  const sitemap = await visitor.get('/sitemap.xml');
  assert.match(sitemap.body, /<loc>http:\/\/127\.0\.0\.1:\d+\/rentals<\/loc>/);
  assert.match(sitemap.body, /\/machinery\/liebherr-mobile-crane<\/loc><lastmod>\d{4}-\d\d-\d\d</);
  assert.doesNotMatch(sitemap.body, /secret-riverside/, 'drafts are not in the sitemap');
  const home = await visitor.get('/');
  assert.match(home.body, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:\d+\/">/);
  assert.match(home.body, /"@type":"Organization"/);
  assert.doesNotMatch(home.body, /noindex/);
  assert.match((await staff.get('/staff')).body, /<meta name="robots" content="noindex, nofollow">/);
});

test('the Google Search Console verification tag is on the site by default', async () => {
  assert.match((await visitor.get('/')).body, /<meta name="google-site-verification" content="U8PTb60tKA2z4aFeILfI75LvMjoYAQfW6cKGG-M17Is">/);
});

test('serves the Google Search Console HTML verification file', async () => {
  const res = await visitor.get('/google750a351f021576fc.html');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body, 'google-site-verification: google750a351f021576fc.html');
});

test('admin can paste the Google Search Console verification tag', async () => {
  const _csrf = await admin.csrf('/staff/company');
  const tag = '<meta name="google-site-verification" content="AbC123_xyz-987654321" />';
  await admin.post('/staff/company', { _csrf, google_site_verification: tag });
  assert.match((await visitor.get('/')).body, /<meta name="google-site-verification" content="AbC123_xyz-987654321">/);
  // Several codes (e.g. old and new web address) can be kept side by side.
  await admin.post('/staff/company', { _csrf, google_site_verification: `${tag} <meta name="google-site-verification" content="NewDomain_code-1234567" />` });
  const both = (await visitor.get('/')).body;
  assert.match(both, /content="AbC123_xyz-987654321"/);
  assert.match(both, /content="NewDomain_code-1234567"/);
  await admin.post('/staff/company', { _csrf, google_site_verification: tag });
  await admin.post('/staff/company', { _csrf, google_site_verification: '"><script>alert(1)</script>' });
  const home = (await visitor.get('/')).body;
  assert.doesNotMatch(home, /<script>alert/);
  assert.match(home, /content="AbC123_xyz-987654321"/, 'an invalid paste keeps the previous code');
});

test('enquiries can be cleared at once: staff mark all handled, only admins delete all', async () => {
  for (const name of ['Ann One', 'Ben Two']) {
    const _csrf = await visitor.csrf('/contact');
    await visitor.post('/contact', { _csrf, name, email: 'x@example.com', message: 'Hello there' });
  }
  let _csrf = await staff.csrf('/staff/enquiries');
  assert.strictEqual((await staff.post('/staff/enquiries/delete-all', { _csrf })).status, 403, 'staff cannot delete all');
  await staff.post('/staff/enquiries/mark-all-handled', { _csrf });
  assert.match((await staff.get('/staff/enquiries')).body, /No open enquiries/);
  assert.match((await staff.get('/staff/enquiries?show=all')).body, /Ann One/, 'handled enquiries are kept');

  _csrf = await admin.csrf('/staff/enquiries');
  await admin.post('/staff/enquiries/delete-all', { _csrf });
  const all = (await admin.get('/staff/enquiries?show=all')).body;
  assert.doesNotMatch(all, /Ann One|Ben Two/);
  assert.match(all, /No enquiries yet/);
});

test('only admins can delete listings', async () => {
  const _csrf = await staff.csrf('/staff/machinery');
  assert.strictEqual((await staff.post(`/staff/machinery/${machineId}/delete`, { _csrf })).status, 403);
  const adminCsrf = await admin.csrf('/staff/machinery');
  assert.strictEqual((await admin.post(`/staff/machinery/${machineId}/delete`, { _csrf: adminCsrf })).status, 302);
  assert.strictEqual((await visitor.get('/machinery/cat-320-script-alert-1-script')).status, 404);
});

test('disabling a staff account logs them out immediately', async () => {
  const _csrf = await admin.csrf('/staff/users');
  const samId = 2; // second account created in this fresh database
  await admin.post(`/staff/users/${samId}`, { _csrf, action: 'disable' });
  const res = await staff.get('/staff');
  assert.match(res.location, /\/staff\/login/);
});

test('the old onrender.com address forwards to the company domain once SITE_URL is set', async () => {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'may-redirect-'));
  const port = 3900 + Math.floor(Math.random() * 90);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, DATA_DIR: dir, UPLOAD_DIR: path.join(dir, 'u'), PORT: String(port), SITE_URL: 'https://musbahalyaqootgroup.com' },
    stdio: 'ignore',
  });
  // fetch() can't set a Host header, so use a raw HTTP request.
  const get = (urlPath, host) =>
    new Promise((resolve, reject) => {
      require('node:http')
        .get({ port, path: urlPath, headers: { host } }, (r) => {
          r.resume();
          resolve({ status: r.statusCode, location: r.headers.location });
        })
        .on('error', reject);
    });
  try {
    let res;
    for (let i = 0; i < 50 && !res; i++) {
      res = await get('/machinery?status=sold', 'may-group-website.onrender.com').catch(() => null);
      if (!res) await new Promise((r) => setTimeout(r, 100));
    }
    assert.strictEqual(res.status, 301);
    assert.strictEqual(res.location, 'https://musbahalyaqootgroup.com/machinery?status=sold');
    assert.strictEqual((await get('/', 'musbahalyaqootgroup.com')).status, 200, 'the new domain itself is served normally');
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
