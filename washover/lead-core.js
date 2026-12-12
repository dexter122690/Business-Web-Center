(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WashoverLeads = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const NOTICE_VERSION = 'bwc-washover-2026-12-12';
  const branches = ['santa-rosa', 'santo-tomas'];
  const packages = ['unsure', 'exterior', 'full'];
  const tagKeys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
  const idKeys = ['utm_id', 'campaign_id', 'adset_id', 'ad_id'];
  const clean = value => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  function attribution(input) {
    const result = {};
    const get = key => input && typeof input.get === 'function' ? input.get(key) : input && input[key];
    for (const key of tagKeys) {
      const value = get(key);
      // Only campaign slugs, never full URLs, click IDs, email, or form fields.
      if (typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(value) && !/\d{7}/.test(value)) result[key] = value;
    }
    for (const key of idKeys) {
      const value = get(key);
      if (typeof value === 'string' && /^\d{5,30}$/.test(value)) result[key] = value;
    }
    return result;
  }
  function manilaDate(now = Date.now()) { return new Date(now + 8 * 3600000).toISOString().slice(0, 10); }
  function normalize(raw) {
    raw = raw && typeof raw === 'object' ? raw : {};
    let phone = clean(raw.phone).replace(/[\s()+.-]/g, '');
    if (/^09\d{9}$/.test(phone)) phone = '63' + phone.slice(1);
    return {
      service: 'washover', branch: clean(raw.branch), intent: clean(raw.intent), package: clean(raw.package),
      vehicle: clean(raw.vehicle), name: clean(raw.name), phone,
      visitDate: raw.intent === 'visit' ? clean(raw.visitDate) : '',
      visitTime: raw.intent === 'visit' ? clean(raw.visitTime) : '',
      color: clean(raw.color), notes: clean(raw.notes), companyWebsite: clean(raw.companyWebsite),
      noticeAcknowledged: raw.noticeAcknowledged === true,
      noticeVersion: NOTICE_VERSION, analyticsAllowed: raw.analyticsAllowed === true,
      attribution: raw.analyticsAllowed === true ? attribution(raw.attribution) : {}
    };
  }
  function validate(raw, now = Date.now()) {
    const value = normalize(raw);
    const errors = {};
    if (!branches.includes(value.branch)) errors.branch = 'Choose Santa Rosa or Santo Tomas.';
    if (!['estimate', 'visit'].includes(value.intent)) errors.intent = 'Choose estimate or visit.';
    if (!packages.includes(value.package)) errors.package = 'Choose a listed package.';
    if (value.name.length < 2 || value.name.length > 100) errors.name = 'Enter your name (2–100 characters).';
    if (value.vehicle.length < 2 || value.vehicle.length > 120) errors.vehicle = 'Enter your vehicle / unit (2–120 characters).';
    if (!/^\d{10,15}$/.test(value.phone)) errors.phone = 'Enter a valid mobile number, e.g. 0917 000 0000.';
    if (value.color.length > 100) errors.color = 'Keep the color description under 100 characters.';
    if (value.notes.length > 1500) errors.notes = 'Keep the additional details under 1,500 characters.';
    if (value.intent === 'visit') {
      const date = value.visitDate;
      const valid = /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date + 'T00:00:00Z')) && new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;
      if (!valid || date < manilaDate(now)) errors['visit-date'] = 'Choose today or a future date (Philippine time).';
      if (value.visitTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.visitTime)) errors['visit-time'] = 'Choose a valid time.';
    }
    if (!value.noticeAcknowledged) errors['privacy-ack'] = 'Please read and acknowledge the inquiry privacy notice.';
    return {value, errors, valid: Object.keys(errors).length === 0};
  }
  function fingerprint(value) {
    return JSON.stringify(['service','branch','intent','package','vehicle','name','phone','visitDate','visitTime','color','notes'].map(key => value[key].toLowerCase()));
  }
  function fault(code, message, status, errors) { return Object.assign(new Error(message), {code, status, errors}); }
  function createTestStore(options = {}) {
    const now = options.now || Date.now;
    const uuid = options.uuid || (() => globalThis.crypto.randomUUID());
    const receipts = new Map(), requests = new Map(), recent = new Map();
    const retention = 24 * 3600000;
    function expire() {
      const before = now() - retention;
      for (const [key, record] of receipts) if (record.time < before) receipts.delete(key);
      for (const [key, record] of requests) if (record.time < before) requests.delete(key);
      for (const [key, times] of recent) { const next = times.filter(t => t > now() - 60000); if (next.length) recent.set(key, next); else recent.delete(key); }
    }
    function submit(raw, requestId, clientKey = 'preview-browser') {
      expire();
      if (!/^[a-zA-Z0-9-]{16,80}$/.test(requestId || '')) throw fault('request_id','Invalid request identifier.',400);
      const checked = validate(raw, now());
      if (checked.value.companyWebsite) throw fault('spam','This test request was blocked by the spam check.',422);
      if (!checked.valid) throw fault('validation','Review the highlighted fields.',422,checked.errors);
      const value = checked.value, signature = JSON.stringify(value), key = clientKey + ':' + requestId;
      const prior = requests.get(key);
      if (prior) {
        if (prior.signature !== signature) throw fault('conflict','The request changed. Use a new request identifier.',409);
        return {...prior.receipt, duplicate:true};
      }
      const print = clientKey + ':' + fingerprint(value);
      const duplicate = receipts.get(print);
      if (duplicate) {
        if (requests.size >= 10000) throw fault('capacity','Test service is full. Try again later.',503);
        requests.set(key, {signature, receipt:duplicate.receipt, time:now()});
        return {...duplicate.receipt, duplicate:true};
      }
      const times = recent.get(clientKey) || [];
      if (times.length >= 5) throw fault('rate_limit','Too many new test inquiries. Wait one minute before trying again.',429);
      if (receipts.size >= 5000 || requests.size >= 10000) throw fault('capacity','Test service is full. Try again later.',503);
      const receipt = {id:'TEST-' + uuid(), eventId:'test-lead-' + uuid(), branch:value.branch, intent:value.intent, package:value.package,
        createdAt:new Date(now()).toISOString(), status:'test-only-not-sent', analyticsAllowed:value.analyticsAllowed, attribution:value.attribution};
      receipts.set(print, {receipt, time:now()});
      requests.set(key, {signature, receipt, time:now()});
      recent.set(clientKey, [...times, now()]);
      return {...receipt, duplicate:false};
    }
    return {submit, count:() => {expire(); return receipts.size;}, clear:() => {receipts.clear(); requests.clear(); recent.clear();}};
  }
  function createEventLedger() {
    let allowed = false;
    const ids = new Set(), events = [];
    function consent(value) { allowed = value === true; if (!allowed) events.splice(0); }
    function pageView() {
      if (!allowed || ids.has('page-view')) return false;
      ids.add('page-view'); events.push({event:'PageView', eventId:'preview-page-view', destination:'simulation only', parameters:{service:'washover'}}); return true;
    }
    function lead(receipt) {
      if (!allowed || !receipt || !receipt.analyticsAllowed || receipt.status !== 'test-only-not-sent' || !/^test-lead-[a-zA-Z0-9-]+$/.test(receipt.eventId || '') || ids.has(receipt.eventId) || !branches.includes(receipt.branch) || !packages.includes(receipt.package)) return false;
      ids.add(receipt.eventId);
      events.push({event:'Lead', eventId:receipt.eventId, destination:'simulation only', parameters:{service:'washover',branch:receipt.branch,package:receipt.package}});
      return true;
    }
    return {consent, pageView, lead, list:() => JSON.parse(JSON.stringify(events)), clear:() => {events.splice(0); ids.clear();}};
  }
  return {NOTICE_VERSION, attribution, normalize, validate, manilaDate, createTestStore, createEventLedger};
});
