import ExcelJS from 'exceljs';

const BASE_COLUMNS = [
  { header: 'Store Name', key: 'storeName', width: 30 },
  { header: 'Website URL', key: 'websiteUrl', width: 40 },
  { header: 'Phone Number', key: 'phoneNumber', width: 20 },
  { header: 'Email Address', key: 'email', width: 30 },
  { header: 'Country', key: 'country', width: 20 },
  { header: 'Town', key: 'town', width: 20 },
];

// Only added when at least one row actually has ZIP-batch metadata (i.e.
// the job used the optional ZIP-codes batch search) — a normal single
// search export looks exactly as it always has, no empty extra columns.
const ZIP_COLUMNS = [
  { header: 'ZIP Code', key: 'discoveryZip', width: 14 },
  { header: 'Discovery ZIPs', key: 'discoveryZips', width: 24 },
];

function addLeadsSheet(workbook, sheetName, stores, countryLabel, town, mode) {
  const includeZipColumns = stores.some((s) => s.discoveryZip || (s.discoveryZips && s.discoveryZips.length));
  const columns = includeZipColumns ? [...BASE_COLUMNS, ...ZIP_COLUMNS] : BASE_COLUMNS;

  const sheet = workbook.addWorksheet(sheetName);
  sheet.columns = columns;

  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1F2937' },
  };

  // mode "numbers" (default): only rows that have a real phone number.
  // mode "all": every scraped row, including "Not found" phone/email.
  const rowsToExport =
    mode === 'all'
      ? stores
      : stores.filter((store) => store.phoneNumber && store.phoneNumber !== 'Not found');

  rowsToExport.forEach((store) => {
    const phoneNumber = store.phoneNumberIsBestGuess
      ? `${store.phoneNumber} (other country — not a confirmed ${countryLabel || 'target-country'} number)`
      : store.phoneNumber;

    sheet.addRow({
      storeName: store.storeName,
      websiteUrl: store.websiteUrl,
      phoneNumber,
      email: store.email,
      country: countryLabel || 'Not specified',
      town: town || 'Not specified',
      discoveryZip: store.discoveryZip || '',
      discoveryZips: (store.discoveryZips || []).join(', '),
    });
  });

  const lastCol = String.fromCharCode('A'.charCodeAt(0) + columns.length - 1);
  sheet.autoFilter = { from: 'A1', to: `${lastCol}1` };
  return sheet;
}

// mode: "numbers" (default) exports only rows with a found phone number;
// "all" exports every scraped row, "Not found" phone/email included.
export async function buildExcelBuffer(stores, searchMeta = {}, sheetTitle = 'Shopify Leads', mode = 'numbers') {
  const { countryName = '', countryCode = '', town = '' } = searchMeta;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Shopify Leads Scraper';
  workbook.created = new Date();

  const countryLabel = [countryName, countryCode].filter(Boolean).join(' ');

  addLeadsSheet(workbook, sheetTitle || 'Shopify Leads', stores, countryLabel, town, mode);

  const buffer = await workbook.xlsx.writeBuffer();
  return buffer;
}

export default { buildExcelBuffer };