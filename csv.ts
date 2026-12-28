import Papa from 'papaparse';

export type CsvDocument = {
  rows: string[][];
  delimiter: string;
  lineEnding: '\n' | '\r\n';
  trailingNewline: boolean;
  bom: boolean;
};

export const parseCsv = (input: string): CsvDocument => {
  const bom = input.startsWith('\uFEFF');
  const text = bom ? input.slice(1) : input;
  const trailingNewline = /(?:\r\n|\n)$/.test(text);
  const parsed = Papa.parse<string[]>(text, { header: false, skipEmptyLines: false });
  // Papa still returns rows for malformed quotes and reports them in parsed.errors; the table previews that best-effort
  // parse instead of refusing the file. UndetectableDelimiter is also reported for ordinary two-column comma files
  // ending in a newline, so parse errors are not treated as fatal here.
  const lineEnding = parsed.meta.linebreak === '\r\n' ? '\r\n' : '\n';
  const rows = parsed.data;
  if (trailingNewline) {
    const last = rows[rows.length - 1];
    if (last?.length === 1 && last[0] === '') rows.pop();
  }
  return { rows, delimiter: parsed.meta.delimiter || ',', lineEnding, trailingNewline, bom };
};

export const serializeCsv = ({ rows, delimiter, lineEnding, trailingNewline, bom }: CsvDocument) => {
  const body = Papa.unparse(rows, { delimiter, newline: lineEnding });
  const last = rows[rows.length - 1];
  const endsWithBlankRow = last !== undefined && last.length <= 1 && (last[0] ?? '') === '';
  return `${bom ? '\uFEFF' : ''}${body}${(trailingNewline || endsWithBlankRow) && rows.length > 0 ? lineEnding : ''}`;
};

// Excel copies a range as tab-separated text, quoting cells that contain tabs, newlines or quotes.
export const parseTsv = (input: string): string[][] => {
  if (input === '') return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let cellStart = true;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char === '"') {
        if (input[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
    } else if (cellStart && char === '"') {
      quoted = true;
      cellStart = false;
    } else if (char === '\t') {
      row.push(cell);
      cell = '';
      cellStart = true;
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && input[index + 1] === '\n') index += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      cellStart = true;
    } else {
      cell += char;
      cellStart = false;
    }
  }
  if (!cellStart || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
};
