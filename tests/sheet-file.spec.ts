import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { openSheetFile } from '../src/files/sheet-file.ts'

describe('a workspace sheet file', () => {
  it('patches an xlsx without touching the other cells', async () => {
    const book = new ExcelJS.Workbook()
    const ws = book.addWorksheet('Orders')
    ws.getCell('A1').value = 'Item'
    ws.getCell('B1').value = new Date(Date.UTC(2026, 0, 2))
    ws.getCell('B1').numFmt = 'dd/mm/yyyy'
    const opened = await openSheetFile('a.xlsx', new Uint8Array(await book.xlsx.writeBuffer()))
    const workbook = JSON.parse(opened.json)
    workbook.sheets[0].cells.A1 = 'Drink'
    workbook.sheets[0].styles = [{ range: 'A1', bg: '#ffff00' }]
    const after = new ExcelJS.Workbook()
    await after.xlsx.load(Buffer.from(await opened.write(JSON.stringify(workbook))) as never)
    const out = after.getWorksheet('Orders')!
    expect(out.getCell('A1').value).toBe('Drink')
    expect((out.getCell('A1').fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FFFFFF00')
    expect(out.getCell('B1').value).toBeInstanceOf(Date)
  })

  it('refuses a file it cannot show whole', async () => {
    const text = Array.from({ length: 2500 }, (_, i) => String(i)).join('\n')
    await expect(openSheetFile('a.csv', new TextEncoder().encode(text))).rejects.toThrow(/bash/)
  })
})
