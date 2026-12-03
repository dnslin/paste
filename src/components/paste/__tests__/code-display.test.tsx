import { renderToStaticMarkup } from 'react-dom/server'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { highlightCode, plainCodeHtml } from '@/lib/highlight'
import { CodeDisplay } from '../code-display'
import { CodeEditor } from '../code-editor'
import { PasteViewer } from '../paste-viewer'

vi.mock('@/lib/highlight', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/highlight')>()
  return {
    ...original,
    plainCodeHtml: vi.fn(original.plainCodeHtml),
    highlightCode: vi.fn(async (code: string) => original.plainCodeHtml(code)),
  }
})

const cases = [
  { name: '65,536 UTF-16 code units', code: 'x'.repeat(65_536), plain: false, lines: 1 },
  { name: '65,537 UTF-16 code units', code: '<img src=x onerror=alert(1)>'.padEnd(65_537, 'x'), plain: true, lines: 1 },
  { name: '2,000 lines', code: '\n'.repeat(1_999), plain: false, lines: 2_000 },
  { name: '2,001 lines', code: '\n'.repeat(2_000), plain: true, lines: 2_001 },
]

beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(highlightCode).mockClear()
  vi.mocked(plainCodeHtml).mockClear()
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe.each(['editor', 'viewer'] as const)('%s preview boundaries', (surface) => {
  it.each(cases)('renders $name with bounded markup', async ({ code, plain, lines }) => {
    const { container } = surface === 'editor'
      ? render(<CodeEditor value={code} onChange={() => {}} language="javascript" />)
      : render(<PasteViewer pasteId="public" initialStatus="active" hasPassword={false} burnCount={null} language="javascript" initialContent={code} />)
    if (surface === 'editor') fireEvent.click(screen.getByRole('tab', { name: '预览' }))
    await act(async () => { vi.advanceTimersByTime(300) })

    expect(container.querySelectorAll('.line')).toHaveLength(plain ? 0 : lines)
    expect(container.querySelectorAll('.line-number')).toHaveLength(plain ? 0 : lines)
    if (plain) {
      expect(container.querySelector('pre code')?.textContent).toBe(code)
      expect(container.querySelector('img, [onerror]')).toBeNull()
      expect(highlightCode).not.toHaveBeenCalled()
      expect(plainCodeHtml).not.toHaveBeenCalled()
      if (surface === 'viewer') {
        const pre = container.querySelector('pre')!
        expect(pre).toHaveClass('whitespace-pre')
        fireEvent.click(screen.getByRole('checkbox', { name: '长行换行' }))
        expect(pre).toHaveClass('whitespace-pre-wrap', '[overflow-wrap:anywhere]')
        expect(pre.textContent).toBe(code)
      }
    } else {
      expect(highlightCode).toHaveBeenCalledExactlyOnceWith(code, 'javascript')
    }
  })
})

it.each(cases)('server renders $name without preparing oversized line markup', ({ code, plain, lines }) => {
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(<CodeDisplay code={code} language="javascript" />)
  expect(host.querySelectorAll('.line')).toHaveLength(plain ? 0 : lines)
  expect(host.querySelectorAll('.line-number')).toHaveLength(plain ? 0 : lines)
  expect(highlightCode).not.toHaveBeenCalled()
  if (plain) {
    expect(plainCodeHtml).not.toHaveBeenCalled()
    expect(host.querySelector('pre code')?.textContent).toBe(code)
    expect(host.querySelector('img, [onerror]')).toBeNull()
  } else {
    expect(plainCodeHtml).toHaveBeenCalledExactlyOnceWith(code)
  }
})

it('discards an in-flight highlight when the content grows beyond the preview limit', async () => {
  let resolveHighlight!: (html: string) => void
  vi.mocked(highlightCode).mockImplementationOnce(() => new Promise((resolve) => { resolveHighlight = resolve }))
  const { container, rerender } = render(<CodeDisplay code="small" language="javascript" />)
  await act(async () => { vi.advanceTimersByTime(0) })
  const code = 'x'.repeat(65_537)
  rerender(<CodeDisplay code={code} language="javascript" />)
  await act(async () => { resolveHighlight('<pre>stale highlight</pre>') })
  expect(container.querySelector('pre code')?.textContent).toBe(code)
  expect(container.querySelectorAll('.line')).toHaveLength(0)
  expect(screen.queryByText('stale highlight')).not.toBeInTheDocument()
})
