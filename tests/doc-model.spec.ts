import { describe, expect, it } from 'vitest'
import { docBlocks, editDoc, htmlToDoc, isBlankDoc, markdownToDoc, parseStoredDoc, storedDoc } from '../src/doc-model.ts'

const md = '# Trip\n\nGo **north** with [a map](https://example.com/).\n\n- tea\n- cake\n   1. plain\n\n| Item | Cost |\n| --- | --- |\n| Tea | 3 |\n\n> remember\n\n```\nconst a = 1\nconst b = 2\n```'

describe('documents', () => {
  it('reads Markdown back as numbered blocks', () => {
    expect(docBlocks(markdownToDoc(md))).toBe('[1] # Trip\n\n[2] Go **north** with [a map](https://example.com/).\n\n[3] - tea\n- cake\n   1. plain\n\n[4] | Item | Cost |\n| --- | --- |\n| Tea | 3 |\n\n[5] > remember\n\n[6] ```\nconst a = 1\nconst b = 2\n```')
  })

  it('converts a document stored as HTML, once: its stored form is stable', () => {
    const stored = storedDoc('<h2>Old</h2><p>kept <em>text</em></p>')
    expect(docBlocks(parseStoredDoc(stored))).toBe('[1] ## Old\n\n[2] kept *text*')
    expect(storedDoc(stored)).toBe(stored)
  })

  it('replaces, inserts and deletes by block number, leaving the other blocks exactly as they were', () => {
    const doc = markdownToDoc(md)
    doc.body.textRuns.find(r => r.ts?.bl === 1)!.ts!.cl = { rgb: '#ff0000' }
    const next = editDoc(doc, [
      { op: 'replace', from: 1, markdown: '# Holiday' },
      { op: 'insert', after: 4, markdown: 'Book early.' },
      { op: 'delete', from: 5, to: 6 },
    ])
    expect(docBlocks(next)).toBe('[1] # Holiday\n\n[2] Go **north** with [a map](https://example.com/).\n\n[3] - tea\n- cake\n   1. plain\n\n[4] | Item | Cost |\n| --- | --- |\n| Tea | 3 |\n\n[5] Book early.')
    expect(next.body.textRuns.find(r => r.ts?.bl === 1)?.ts?.cl).toEqual({ rgb: '#ff0000' })
    expect(Object.keys(next.tableSource)).toEqual(Object.keys(doc.tableSource))
  })

  it('says what is wrong with an operation', () => {
    const doc = markdownToDoc('one\n\ntwo')
    expect(() => editDoc(doc, [{ op: 'replace', from: 9, markdown: 'x' }])).toThrow(/from must be a block number from 1 to 2/u)
    expect(() => editDoc(doc, [{ op: 'insert', after: 1 }])).toThrow(/markdown is required/u)
    expect(() => editDoc(doc, [{ op: 'delete', from: 1 }, { op: 'delete', from: 1 }])).toThrow(/already/u)
  })

  it('knows a blank document and drops script addresses', () => {
    expect(isBlankDoc('<p></p>')).toBe(true)
    expect(isBlankDoc(storedDoc('<p>x</p>'))).toBe(false)
    expect(htmlToDoc('<p><a href="javascript:alert(1)">x</a></p>').body.customRanges).toEqual([])
  })
})
