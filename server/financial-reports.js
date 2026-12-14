'use strict';

const dns = require('dns').promises;
const https = require('https');
const net = require('net');
const path = require('path');
const ExcelJS = require('exceljs');

const MAX_REPORT_BYTES = 10 * 1024 * 1024;
const MAX_REPORT_TEXT = 120_000;
const ALLOWED_EXTENSIONS = new Set(['.csv', '.pdf', '.xlsx']);

function reportError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function isPublicAddress(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const octets = address.split('.').map(Number);
    const [first, second] = octets;
    const [third] = octets.slice(2);
    return !(
      first === 0 || first === 10 || first === 127 || first >= 224
      || (first === 100 && second >= 64 && second <= 127)
      || (first === 169 && second === 254)
      || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168)
      || (first === 192 && second === 0 && (third === 0 || third === 2))
      || (first === 192 && second === 88 && third === 99)
      || (first === 198 && (second === 18 || second === 19))
      || (first === 198 && second === 51 && third === 100)
      || (first === 203 && second === 0 && third === 113)
    );
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    const parts = normalized.split(':');
    const first = Number.parseInt(parts[0], 16);
    const second = Number.parseInt(parts[1], 16);
    return first >= 0x2000 && first <= 0x3fff
      && !(first === 0x2001 && (second === 0x0db8 || second === 0))
      && !normalized.startsWith('2002:')
      && first !== 0x3fff;
  }
  return false;
}

async function resolvePublicHost(hostname) {
  const normalizedHost = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(normalizedHost)) {
    if (!isPublicAddress(normalizedHost)) throw reportError('URL không được trỏ đến địa chỉ mạng nội bộ.');
    return [{ address: normalizedHost, family: net.isIP(normalizedHost) }];
  }

  let addresses;
  let lookupTimer;
  try {
    addresses = await Promise.race([
      dns.lookup(normalizedHost, { all: true, verbatim: true }),
      new Promise((_resolve, reject) => {
        lookupTimer = setTimeout(() => reject(new Error('DNS lookup timeout')), 5000);
      }),
    ]);
  } catch (_error) {
    throw reportError('Không thể phân giải tên miền của URL.', 400);
  } finally {
    clearTimeout(lookupTimer);
  }
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw reportError('URL không được trỏ đến địa chỉ mạng nội bộ.');
  }
  return addresses;
}

function requestHttps(url, addresses) {
  return new Promise((resolve, reject) => {
    const request = https.request({
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: 443,
      method: 'GET',
      path: `${url.pathname}${url.search}`,
      headers: { Accept: 'application/pdf, text/csv, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
      lookup: (_hostname, options, callback) => {
        if (options && options.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      },
      timeout: 15_000,
      rejectUnauthorized: true,
    }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume();
        resolve({ redirect: response.headers.location });
        return;
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        reject(reportError(`Không tải được báo cáo từ URL (HTTP ${response.statusCode}).`, 502));
        return;
      }

      const declaredLength = Number(response.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_REPORT_BYTES) {
        response.destroy();
        reject(reportError('File báo cáo vượt quá giới hạn 10 MB.', 413));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_REPORT_BYTES) {
          response.destroy(reportError('File báo cáo vượt quá giới hạn 10 MB.', 413));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({
        buffer: Buffer.concat(chunks),
        contentType: String(response.headers['content-type'] || '').split(';')[0].toLowerCase(),
      }));
      response.on('error', reject);
    });

    request.on('timeout', () => request.destroy(reportError('Tải file báo cáo quá thời gian.', 504)));
    request.on('error', reject);
    request.end();
  });
}

async function downloadReport(urlValue) {
  if (typeof urlValue !== 'string' || urlValue.length > 2048) {
    throw reportError('URL báo cáo không hợp lệ.');
  }
  let current;
  try {
    current = new URL(urlValue);
  } catch (_error) {
    throw reportError('URL báo cáo không hợp lệ.');
  }
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    if (current.protocol !== 'https:' || current.username || current.password || current.port && current.port !== '443') {
      throw reportError('Chỉ hỗ trợ URL HTTPS công khai dùng cổng mặc định.');
    }
    const addresses = await resolvePublicHost(current.hostname);
    const result = await requestHttps(current, addresses);
    if (!result.redirect) {
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(current.pathname);
      } catch (_error) {
        throw reportError('Đường dẫn file trong URL không hợp lệ.');
      }
      const name = path.basename(decodedPath.replace(/\\/g, '/')) || 'bao-cao';
      return {
        name,
        buffer: result.buffer,
        contentType: result.contentType,
      };
    }
    if (redirects === 3) throw reportError('URL chuyển hướng quá nhiều lần.', 502);
    try {
      current = new URL(result.redirect, current);
    } catch (_error) {
      throw reportError('URL chuyển hướng không hợp lệ.', 502);
    }
  }
  throw reportError('Không thể tải báo cáo từ URL.', 502);
}

function extensionFor(name, contentType = '') {
  const extension = path.extname(name).toLowerCase();
  if (ALLOWED_EXTENSIONS.has(extension)) return extension;
  if (contentType === 'application/pdf') return '.pdf';
  if (contentType === 'text/csv' || contentType === 'text/plain') return '.csv';
  if (contentType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
    return '.xlsx';
  }
  return '';
}

async function prepareReport({ name, buffer, contentType = '' }) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw reportError('File báo cáo đang trống.');
  if (buffer.length > MAX_REPORT_BYTES) throw reportError('File báo cáo vượt quá giới hạn 10 MB.', 413);
  const extension = extensionFor(name, contentType);
  if (!extension) throw reportError('Chỉ hỗ trợ báo cáo định dạng PDF, CSV hoặc XLSX.');

  if (extension === '.pdf') {
    if (!buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      throw reportError('Nội dung file không phải PDF hợp lệ.');
    }
    return {
      name: path.basename(name.replace(/\\/g, '/')),
      mimeType: 'application/pdf',
      inlineData: buffer.toString('base64'),
    };
  }

  let text;
  if (extension === '.csv') {
    text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  } else {
    if (buffer.subarray(0, 2).toString('ascii') !== 'PK') {
      throw reportError('Nội dung file không phải XLSX hợp lệ.');
    }
    try {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(buffer);
      let outputSize = 0;
      text = workbook.worksheets.slice(0, 10).map((sheet) => {
        const lines = [`Sheet: ${sheet.name}`];
        sheet.eachRow({ includeEmpty: false }, (row) => {
          if (outputSize >= MAX_REPORT_TEXT || lines.length > 5000) return;
          const columns = Math.min(row.cellCount, 80);
          const values = [];
          for (let column = 1; column <= columns; column += 1) {
            const value = row.getCell(column).text.replace(/\s+/g, ' ').trim();
            values.push(value.includes(',') || value.includes('"')
              ? `"${value.replace(/"/g, '""')}"`
              : value);
          }
          const line = values.join(',');
          outputSize += line.length + 1;
          lines.push(line);
        });
        return lines.join('\n');
      }).join('\n\n');
    } catch (_error) {
      throw reportError('Không thể đọc nội dung file XLSX.');
    }
  }

  text = text.replace(/\u0000/g, '').trim();
  if (!text) throw reportError('Không tìm thấy dữ liệu văn bản trong báo cáo.');
  if (text.length > MAX_REPORT_TEXT) {
    text = `${text.slice(0, MAX_REPORT_TEXT)}\n\n[Đã lược bớt nội dung vượt quá giới hạn phân tích.]`;
  }
  return {
    name: path.basename(name.replace(/\\/g, '/')),
    mimeType: 'text/plain',
    text,
  };
}

module.exports = {
  MAX_REPORT_BYTES,
  isPublicAddress,
  downloadReport,
  prepareReport,
};
