import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import type { App } from 'vue'
import OrgLogoEditor from '../src/components/OrgLogoEditor.vue'

interface EditorProps {
  src: string | null
  pending: boolean
  hasSaved: boolean
  disabled: boolean
  profileExists: boolean
  isZh: boolean
  message?: string
  error?: string
}

const pngLogo = 'data:image/png;base64,AAAA'
const jpegLogo = 'data:image/jpeg;base64,BBBB'

const mounted: Array<{ app: App<Element>; container: HTMLDivElement }> = []

async function flushUi(): Promise<void> {
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

function mountEditor(overrides: Partial<EditorProps> = {}) {
  const props = reactive<EditorProps>({
    src: null,
    pending: false,
    hasSaved: false,
    disabled: false,
    profileExists: true,
    isZh: true,
    ...overrides,
  })
  const onSelect = vi.fn()
  const onSave = vi.fn()
  const onRemove = vi.fn()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({
    setup() {
      return () => h(OrgLogoEditor, {
        ...props,
        onSelect,
        onSave,
        onRemove,
      })
    },
  })
  app.mount(container)
  mounted.push({ app, container })
  async function setProps(next: Partial<EditorProps>): Promise<void> {
    Object.assign(props, next)
    await flushUi()
  }
  return { container, onSelect, onSave, onRemove, setProps }
}

function q<T extends HTMLElement = HTMLElement>(container: ParentNode, selector: string): T | null {
  return container.querySelector<T>(selector)
}

async function click(element: HTMLElement | null): Promise<void> {
  if (!element) throw new Error('Expected clickable element')
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await flushUi()
}

async function chooseFile(container: ParentNode, file: File | null): Promise<HTMLInputElement> {
  const input = q<HTMLInputElement>(container, '[data-testid="org-logo-input"]')
  if (!input) throw new Error('Expected file input')
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: file ? [file] : [],
  })
  input.dispatchEvent(new Event('change'))
  await flushUi()
  return input
}

afterEach(() => {
  while (mounted.length) {
    const { app, container } = mounted.pop()!
    app.unmount()
    container.remove()
  }
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('OrgLogoEditor', () => {
  it('中文界面给出标志说明、文件入口和两个需显式点击的动作', () => {
    const { container } = mountEditor()
    const input = q<HTMLInputElement>(container, '[data-testid="org-logo-input"]')!
    const label = container.querySelector(`label[for="${input.id}"]`)
    expect(q(container, 'h2')?.textContent).toBe('企业标志')
    expect(container.textContent).toContain('仅接受 PNG 或 JPEG。选择文件后不会自动保存，需要再点击保存。')
    expect(label?.textContent).toBe('选择标志文件')
    expect(input.labels?.[0]).toBe(label)
    expect(input.accept).toBe('image/png,image/jpeg,.png,.jpg,.jpeg')
    expect(input.multiple).toBe(false)
    expect(input.name).toBe('')
    expect(input.disabled).toBe(false)
    expect(q(container, '[data-testid="org-logo-save"]')?.textContent?.trim()).toBe('保存标志')
    expect(q<HTMLButtonElement>(container, '[data-testid="org-logo-save"]')?.type).toBe('button')
    expect(q(container, '[data-testid="org-logo-remove"]')?.textContent?.trim()).toBe('移除标志')
    expect(q(container, '[data-testid="org-logo-empty"]')?.textContent).toBe('尚未设置标志')
    expect(q(container, 'form, a')).toBeNull()
    const described = input.getAttribute('aria-describedby')?.split(/\s+/) ?? []
    expect(described.length).toBeGreaterThan(0)
    expect(described.every((id) => document.getElementById(id)?.isConnected)).toBe(true)
  })

  it('英文界面使用对应文案', async () => {
    const { container, setProps } = mountEditor({ isZh: false, profileExists: false })
    expect(q(container, 'h2')?.textContent).toBe('Enterprise logo')
    expect(container.textContent).toContain('PNG or JPEG only. Choosing a file does not save it; click Save to apply it.')
    expect(q(container, 'label')?.textContent).toBe('Choose a logo file')
    expect(q(container, '[data-testid="org-logo-save"]')?.textContent?.trim()).toBe('Save logo')
    expect(q(container, '[data-testid="org-logo-remove"]')?.textContent?.trim()).toBe('Remove logo')
    expect(q(container, '[data-testid="org-logo-need-profile"]')?.textContent).toBe('Save the enterprise full name before setting a logo.')
    expect(q(container, '[data-testid="org-logo-empty"]')?.textContent).toBe('No logo yet')

    await setProps({ isZh: true })
    expect(q(container, 'h2')?.textContent).toBe('企业标志')
    expect(q(container, '[data-testid="org-logo-need-profile"]')?.textContent).toBe('请先保存企业全称，然后再设置标志。')
  })

  it('选择 PNG 或 JPEG 只发出 select，清空输入后可再次选择同一文件', async () => {
    const { container, onSelect, onSave, onRemove } = mountEditor()
    const png = new File(['png'], 'mark.png', { type: 'image/png' })
    const jpeg = new File(['jpeg'], 'mark.jpg', { type: 'image/jpeg' })
    const jpg = new File(['jpg'], 'mark.jpeg', { type: 'image/jpg' })

    const input = await chooseFile(container, png)
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith(png)
    expect(onSave).not.toHaveBeenCalled()
    expect(onRemove).not.toHaveBeenCalled()
    expect(input.value).toBe('')
    expect(q<HTMLButtonElement>(container, '[data-testid="org-logo-save"]')?.disabled).toBe(true)

    await chooseFile(container, png)
    await chooseFile(container, jpeg)
    await chooseFile(container, jpg)
    expect(onSelect).toHaveBeenCalledTimes(4)
    expect(onSelect).toHaveBeenLastCalledWith(jpg)
    expect(onSave).not.toHaveBeenCalled()
  })

  it('将每个选中的文件交给父层按内容判断，包括系统没有提供 MIME 的文件', async () => {
    const { container, onSelect } = mountEditor()
    const gif = new File(['gif'], 'mark.gif', { type: 'image/gif' })
    const untyped = new File(['bin'], 'mark.bin', { type: '' })
    const input = await chooseFile(container, gif)
    expect(onSelect).toHaveBeenNthCalledWith(1, gif)
    expect(input.value).toBe('')

    await chooseFile(container, untyped)
    await chooseFile(container, null)
    expect(onSelect).toHaveBeenNthCalledWith(2, untyped)
    expect(onSelect).toHaveBeenCalledTimes(2)
  })

  it('只有待保存文件被显式点击后才发出 save，移除只在已有保存标志时发出', async () => {
    const { container, onSelect, onSave, onRemove, setProps } = mountEditor()
    const save = q<HTMLButtonElement>(container, '[data-testid="org-logo-save"]')!
    const remove = q<HTMLButtonElement>(container, '[data-testid="org-logo-remove"]')!
    expect(save.disabled).toBe(true)
    expect(remove.disabled).toBe(true)
    await click(save)
    await click(remove)
    expect(onSave).not.toHaveBeenCalled()
    expect(onRemove).not.toHaveBeenCalled()

    await setProps({ pending: true })
    expect(save.disabled).toBe(false)
    expect(remove.disabled).toBe(true)
    expect(q(container, '[data-testid="org-logo-pending"]')?.getAttribute('role')).toBe('status')
    expect(q(container, '[data-testid="org-logo-pending"]')?.textContent).toBe('已选择新标志，尚未保存。')
    expect(save.getAttribute('aria-describedby')).toBe(q(container, '[data-testid="org-logo-pending"]')?.id)
    await click(save)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onRemove).not.toHaveBeenCalled()

    await setProps({ pending: false, hasSaved: true })
    expect(save.disabled).toBe(true)
    expect(remove.disabled).toBe(false)
    await click(save)
    await click(remove)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('没有企业资料时必须先保存全称，三个控件都不发出事件', async () => {
    const { container, onSelect, onSave, onRemove } = mountEditor({
      profileExists: false,
      pending: true,
      hasSaved: true,
      src: pngLogo,
    })
    const input = q<HTMLInputElement>(container, '[data-testid="org-logo-input"]')!
    const save = q<HTMLButtonElement>(container, '[data-testid="org-logo-save"]')!
    const remove = q<HTMLButtonElement>(container, '[data-testid="org-logo-remove"]')!
    expect(input.disabled).toBe(true)
    expect(save.disabled).toBe(true)
    expect(remove.disabled).toBe(true)
    expect(q(container, '[data-testid="org-logo-need-profile"]')?.getAttribute('role')).toBe('status')
    expect(input.getAttribute('aria-describedby')?.split(/\s+/)).toContain(
      q(container, '[data-testid="org-logo-need-profile"]')?.id,
    )

    await chooseFile(container, new File(['png'], 'mark.png', { type: 'image/png' }))
    await click(save)
    await click(remove)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
    expect(onRemove).not.toHaveBeenCalled()
    expect(q<HTMLImageElement>(container, '[data-testid="org-logo-preview-light"] img')?.getAttribute('src')).toBe(pngLogo)
  })

  it('disabled 时不能选择、保存或移除', async () => {
    const { container, onSelect, onSave, onRemove } = mountEditor({
      disabled: true,
      pending: true,
      hasSaved: true,
      src: jpegLogo,
    })
    expect(q<HTMLInputElement>(container, '[data-testid="org-logo-input"]')?.disabled).toBe(true)
    expect(q<HTMLButtonElement>(container, '[data-testid="org-logo-save"]')?.disabled).toBe(true)
    expect(q<HTMLButtonElement>(container, '[data-testid="org-logo-remove"]')?.disabled).toBe(true)
    await chooseFile(container, new File(['png'], 'mark.png', { type: 'image/png' }))
    await click(q(container, '[data-testid="org-logo-save"]'))
    await click(q(container, '[data-testid="org-logo-remove"]'))
    expect(onSelect).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
    expect(onRemove).not.toHaveBeenCalled()
  })

  it('有可展示的 src 时同时给出浅色和深色预览，img 为装饰', async () => {
    const { container, setProps } = mountEditor({ src: ` ${pngLogo} ` })
    const light = q(container, '[data-testid="org-logo-preview-light"]')
    const dark = q(container, '[data-testid="org-logo-preview-dark"]')
    expect(light?.classList.contains('org-logo-editor__preview--light')).toBe(true)
    expect(dark?.classList.contains('org-logo-editor__preview--dark')).toBe(true)
    expect(light?.querySelector('figcaption')?.textContent).toBe('浅色背景')
    expect(dark?.querySelector('figcaption')?.textContent).toBe('深色背景')
    const images = [light, dark].map((preview) => preview?.querySelector('img'))
    expect(images.map((image) => image?.getAttribute('src'))).toEqual([pngLogo, pngLogo])
    expect(images.every((image) => image?.getAttribute('alt') === '')).toBe(true)
    expect(q(container, '[data-testid="org-logo-empty"]')).toBeNull()

    await setProps({ src: jpegLogo, isZh: false })
    expect(q(container, '[data-testid="org-logo-preview-light"] figcaption')?.textContent).toBe('Light background')
    expect(q(container, '[data-testid="org-logo-preview-dark"] img')?.getAttribute('src')).toBe(jpegLogo)
  })

  it('空 src 和非图片数据 URL 不生成预览 img', async () => {
    const { container, setProps } = mountEditor()
    expect(container.querySelector('img')).toBeNull()
    for (const src of ['', '   ', 'not-a-data-url', 'data:image/svg+xml,svg', 'data:text/plain,hi']) {
      await setProps({ src })
      expect(q(container, '[data-testid="org-logo-preview-light"]')).toBeNull()
      expect(q(container, '[data-testid="org-logo-preview-dark"]')).toBeNull()
      expect(container.querySelector('img')).toBeNull()
      if (src.trim()) expect(container.innerHTML).not.toContain(src.trim())
    }
  })

  it('message 进入 status，error 进入 alert，标记按文本显示', async () => {
    const malicious = '<img src=x onerror=alert(1)>'
    const { container, setProps } = mountEditor({
      message: '已保存标志',
      error: '标志未能保存',
    })
    const message = q(container, '[data-testid="org-logo-message"]')
    const error = q(container, '[data-testid="org-logo-error"]')
    expect(message?.getAttribute('role')).toBe('status')
    expect(message?.textContent).toBe('已保存标志')
    expect(error?.getAttribute('role')).toBe('alert')
    expect(error?.textContent).toBe('标志未能保存')
    expect(q<HTMLInputElement>(container, '[data-testid="org-logo-input"]')?.getAttribute('aria-invalid')).toBe('true')
    expect(q<HTMLInputElement>(container, '[data-testid="org-logo-input"]')?.getAttribute('aria-describedby')?.split(/\s+/)).toContain(error?.id)

    await setProps({ message: ` ${malicious} `, error: '   ' })
    expect(q(container, '[data-testid="org-logo-message"]')?.textContent).toBe(malicious)
    expect(q(container, '[data-testid="org-logo-error"]')).toBeNull()
    expect(container.querySelector('[data-testid="org-logo-message"] img')).toBeNull()
    expect(container.querySelector('[onerror]')).toBeNull()
    expect(q<HTMLInputElement>(container, '[data-testid="org-logo-input"]')?.hasAttribute('aria-invalid')).toBe(false)
  })

  it('预览和选择都不发起请求', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'))
    const { container } = mountEditor({ src: pngLogo, pending: true })
    await chooseFile(container, new File(['png'], 'mark.png', { type: 'image/png' }))
    expect(container.querySelectorAll('img')).toHaveLength(2)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
