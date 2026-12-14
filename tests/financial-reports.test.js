'use strict';

const assert = require('assert');
const ExcelJS = require('exceljs');
const {
  isPublicAddress, prepareReport, downloadReport,
} = require('../server/financial-reports');
const { normalizeFinancialReport } = require('../server/gemini');

async function run() {
  const csv = await prepareReport({
    name: 'quarterly.csv',
    buffer: Buffer.from('\uFEFFChỉ tiêu,2025\nDoanh thu,1200\n'),
  });
  assert.strictEqual(csv.mimeType, 'text/plain');
  assert(csv.text.includes('Doanh thu,1200'));

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('KQKD');
  sheet.addRows([['Chỉ tiêu', '2025'], ['Doanh thu', 1200]]);
  const spreadsheet = await prepareReport({
    name: 'financials.xlsx',
    buffer: await workbook.xlsx.writeBuffer(),
  });
  assert(spreadsheet.text.includes('Sheet: KQKD'));
  assert(spreadsheet.text.includes('Doanh thu'));

  const pdf = await prepareReport({
    name: 'report.pdf',
    buffer: Buffer.from('%PDF-1.4 test document'),
  });
  assert.strictEqual(pdf.mimeType, 'application/pdf');
  assert(pdf.inlineData);

  await assert.rejects(
    prepareReport({ name: 'report.exe', buffer: Buffer.from('not a report') }),
    /Chỉ hỗ trợ/,
  );
  await assert.rejects(
    prepareReport({ name: 'report.pdf', buffer: Buffer.from('not a PDF') }),
    /PDF hợp lệ/,
  );

  assert.strictEqual(isPublicAddress('8.8.8.8'), true);
  assert.strictEqual(isPublicAddress('192.0.2.10'), false);
  assert.strictEqual(isPublicAddress('127.0.0.1'), false);
  assert.strictEqual(isPublicAddress('::1'), false);
  assert.strictEqual(isPublicAddress('2001:4860:4860::8888'), true);

  await Promise.all([
    assert.rejects(downloadReport('http://example.com/report.pdf'), /HTTPS/),
    assert.rejects(downloadReport('https://127.0.0.1/report.pdf'), /mạng nội bộ/),
  ]);

  const analysis = normalizeFinancialReport({
    summary: 'Doanh thu tăng trong kỳ.',
    company: 'Công ty A',
    period: 'Năm 2025',
    keyMetrics: [{ label: 'Doanh thu', value: '1.200 tỷ', context: 'Tăng so với kỳ trước.' }],
    strengths: ['Doanh thu tăng.'],
    risks: ['Biên lợi nhuận giảm.'],
    conclusion: 'Cần theo dõi chi phí.',
  });
  assert.strictEqual(analysis.keyMetrics.length, 1);
  assert(analysis.disclaimer);
  console.log('✓ Đọc báo cáo, kiểm tra URL và chuẩn hóa kết quả phân tích');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
