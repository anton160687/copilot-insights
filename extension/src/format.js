'use strict';

function tokens(value) {
  const number = Number(value) || 0;
  if (Math.abs(number) >= 1e9) {
    return `${(number / 1e9).toFixed(2)}B`;
  }
  if (Math.abs(number) >= 1e6) {
    return `${(number / 1e6).toFixed(2)}M`;
  }
  if (Math.abs(number) >= 1e4) {
    return `${Math.round(number / 1e3)}K`;
  }
  return String(number);
}

function usd(value) {
  const number = Number(value) || 0;
  return number > 0 ? `$${number.toFixed(2)}` : '—';
}

function date(value) {
  if (!value) {
    return '—';
  }
  return String(value).slice(0, 16).replace('T', ' ');
}

function shortId(value) {
  return String(value || '').slice(0, 8);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

module.exports = { tokens, usd, date, shortId, escapeHtml };
