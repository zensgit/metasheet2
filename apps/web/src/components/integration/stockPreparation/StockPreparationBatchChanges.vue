<template>
  <section class="batch-changes" aria-labelledby="stock-prep-batch-changes-heading">
    <h3 id="stock-prep-batch-changes-heading">{{ bi('PLM 批次变更', 'PLM batch changes') }}</h3>
    <button
      v-if="!changes" type="button" class="batch-changes__button" :disabled="loading"
      data-testid="stock-prep-batch-changes-load" @click="load(page)"
    >{{ loading ? bi('正在读取…', 'Loading…') : bi('查看本批变更', 'View batch changes') }}</button>
    <p v-if="failure" role="status" data-testid="stock-prep-batch-changes-failure" :data-reason="failure.reason">{{ failure.text }}</p>
    <template v-if="changes">
      <p role="status" data-testid="stock-prep-batch-changes-baseline">
        {{ changes.baseSnapshotVersion === null ? bi('首批接收，作为后续比较基准', 'First receipt, used as the baseline for later batches')
          : bi(`与 PLM 第 ${changes.baseSnapshotVersion} 批比较`, `Compared with PLM batch ${changes.baseSnapshotVersion}`) }}
      </p>
      <ul v-if="visibleKinds.length || changes.reviewCount" class="batch-changes__counts" data-testid="stock-prep-batch-changes-counts">
        <li v-for="kind in visibleKinds" :key="kind">{{ label(kind) }} {{ changes.counts[kind] }}</li>
        <li v-if="changes.reviewCount">{{ bi('待核对', 'Needs review') }} {{ changes.reviewCount }}</li>
      </ul>
      <p v-if="notCompared" role="status" data-testid="stock-prep-batch-changes-not-compared">
        {{ bi(`有些内容缺少记录，无法判断是否变化：${notCompared}。请到 PLM 核对。`,
              `Some content was not recorded, so it cannot be compared: ${notCompared}. Check it in PLM.`) }}
      </p>
      <p v-if="unchanged" data-testid="stock-prep-batch-changes-none">{{ unchanged }}</p>
      <div v-if="changes.rows.length" class="batch-changes__scroll" role="region" tabindex="0" aria-labelledby="stock-prep-batch-changes-heading">
        <table data-testid="stock-prep-batch-changes">
          <thead>
            <tr>
              <th scope="col">{{ bi('物料', 'Material') }}</th>
              <th scope="col">{{ bi('变更', 'Change') }}</th>
              <th scope="col">{{ bi('PLM 数量', 'PLM quantity') }}</th>
              <th scope="col">{{ bi('规格型号', 'Specification') }}</th>
              <th v-if="hasOtherContent" scope="col">{{ bi('其他内容', 'Other content') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in changes.rows" :key="row.snapshotLineId">
              <td>
                {{ row.componentCode ?? row.componentName ?? '—' }}
                <small v-if="row.componentCode && row.componentName">{{ row.componentName }}</small>
              </td>
              <td>{{ row.changes.map(label).join(bi('、', ', ')) }}</td>
              <td>
                {{ quantities(row) }}
                <small v-if="hasDirection(row)">{{ delta(row) }}</small>
              </td>
              <td>{{ compare(row.beforeSpecification, row.afterSpecification, row.changes.includes('specChanged') ? notRecorded() : '—') }}</td>
              <td v-if="hasOtherContent"><div v-for="line in otherContent(row)" :key="line">{{ line }}</div></td>
            </tr>
          </tbody>
        </table>
      </div>
      <template v-if="changes.reviewItems?.length">
        <p>{{ bi('以下物料有系统无法自动判断的地方，请到 PLM 核对。其中能确定的变化，仍会列在变更表里。',
                 'Something about these materials could not be compared for certain. Check them in PLM. Changes that are certain are still listed in the change table.') }}</p>
        <ul class="batch-changes__review" data-testid="stock-prep-batch-changes-review">
          <li v-for="(item, index) in changes.reviewItems" :key="index">
            <strong>{{ item.componentCode ?? item.componentName ?? bi('没有图号和名称的物料', 'Material with no code or name') }}</strong>{{ reviewMaterial(item) }}
            · {{ reviewReason(item.reason) }}
            <small>{{ bi(`第 ${changes.baseSnapshotVersion} 批 ${item.beforeLines} 行，第 ${changes.snapshotVersion} 批 ${item.afterLines} 行`,
                         `Batch ${changes.baseSnapshotVersion}: ${item.beforeLines} line(s), batch ${changes.snapshotVersion}: ${item.afterLines} line(s)`) }}</small>
          </li>
        </ul>
      </template>
      <div class="batch-changes__actions">
        <template v-if="changes.page.count > 1">
          <button
            type="button" class="batch-changes__button" :disabled="changes.page.index === 0"
            data-testid="stock-prep-batch-changes-prev" @click="load(changes.page.index - 1)"
          >{{ bi('上一页', 'Previous') }}</button>
          <span>{{ changes.page.index + 1 }} / {{ changes.page.count }}</span>
          <button
            type="button" class="batch-changes__button" :disabled="changes.page.next === null"
            data-testid="stock-prep-batch-changes-next" @click="load(changes.page.next)"
          >{{ bi('下一页', 'Next') }}</button>
        </template>
        <button type="button" class="batch-changes__button" @click="close">{{ bi('收起变更', 'Close changes') }}</button>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import type { IntegrationApiErrorFields } from '../../../services/integration/workbench'
import {
  getStockPreparationSnapshotChanges, STOCK_PREPARATION_BATCH_DETAIL_KINDS,
  type StockPreparationBatchChangeKind, type StockPreparationBatchReviewItem, type StockPreparationProjectBatch, type StockPreparationSnapshotChanges,
} from '../../../services/integration/stockPreparation/bomSnapshotDiff'

const props = defineProps<{ batch: StockPreparationProjectBatch; isCurrent: () => boolean }>()
const emit = defineEmits<{ (e: 'access-lost'): void }>()
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const labels: Record<StockPreparationBatchChangeKind, [string, string]> = {
  added: ['新增物料', 'Added material'],
  removed: ['移除物料', 'Removed material'],
  increased: ['数量增加', 'Quantity increased'],
  decreased: ['数量减少', 'Quantity decreased'],
  specChanged: ['规格变更', 'Specification changed'],
  unitChanged: ['单位变更', 'Unit changed'],
  positionChanged: ['BOM 位置变更', 'BOM position changed'],
  levelChanged: ['BOM 层级变更', 'BOM level changed'],
  parentChanged: ['上级变更', 'Parent changed'],
  versionChanged: ['版本变更', 'Version changed'],
  materialChanged: ['材料变更', 'Material grade changed'],
  nameChanged: ['名称变更', 'Name changed'],
  perLevelChanged: ['单层用量变更', 'Per-level quantity changed'],
  statusChanged: ['状态变更', 'Status changed'],
  contentChanged: ['来源内容变更', 'Source content changed'],
}
const fieldLabels: Record<string, [string, string]> = {
  sourceVersion: ['版本', 'Version'],
  material: ['材料', 'Material grade'],
  componentName: ['名称', 'Name'],
  specification: ['规格', 'Specification'],
  quantity: ['数量', 'Quantity'],
  parentCode: ['上级图号', 'Parent code'],
  parentVersion: ['上级版本', 'Parent version'],
  parentName: ['上级名称', 'Parent name'],
  bomLevel: ['BOM 层级', 'BOM level'],
  perLevelQuantity: ['单层用量', 'Per-level quantity'],
  lineStatus: ['状态', 'Status'],
  sourceContent: ['来源内容', 'Source content'],
}
const statusLabels: Record<string, [string, string]> = {
  active: ['有效', 'Active'], inactive: ['失效', 'Inactive'],
}
const reviewReasons: Record<string, [string, string]> = {
  position_ambiguous: ['有多行位置不同，分不清哪一行对应哪一行', 'Several lines are at different positions, so they cannot be matched one to one'],
  position_duplicate: ['同一 BOM 位置有重复行', 'More than one line is at the same BOM position'],
  position_missing: ['有的行没有记录 BOM 位置', 'A line has no recorded BOM position'],
  code_missing: ['有的行没有图号', 'A line has no drawing number'],
  part_unclear: ['图号相同、位置不同，归档的内容不足以判断是不是同一种零件', 'Same drawing number at different positions. The archive does not show whether they are the same part'],
  parent_unclear: ['分不清它的上级在两批里是不是同一个，所以不能确定它有没有换位置', 'It is unclear whether its parent is the same in both batches, so a move cannot be confirmed or ruled out'],
  quantity_unreadable: ['有一批的数量缺失或为负数', 'The quantity is missing or negative in one of the batches'],
  unit_missing: ['数量不同，但两批都没有记录单位', 'The quantities differ but neither batch recorded a unit'],
}

const changes = ref<StockPreparationSnapshotChanges | null>(null)
const page = ref(0)
const loading = ref(false)
const failure = ref<{ reason: string; text: string } | null>(null)
const canLoadDetails = computed(() => !changes.value && !loading.value)
const visibleKinds = computed(() => STOCK_PREPARATION_BATCH_DETAIL_KINDS.filter(kind => (changes.value?.counts[kind] ?? 0) > 0))
const notCompared = computed(() => Object.entries(changes.value?.notCompared ?? {}).filter(([, count]) => count > 0)
  .map(([field, count]) => bi(`${fieldLabel(field)} ${count} 行`, `${fieldLabel(field)} (${count} lines)`)).join(bi('、', ', ')))
const hasOtherContent = computed(() => changes.value?.rows.some(row => otherContent(row).length > 0) ?? false)
// Say "nothing changed" only about what was really compared.
const unchanged = computed(() => {
  const result = changes.value
  if (!result || result.baseSnapshotVersion === null || visibleKinds.value.length || result.reviewCount) return ''
  // An older server compares a quantity or specification only where both batches recorded one.
  if (!result.reviewItems) return bi('本批未发现新增或移除，两批都有记录的数量和规格也没有变化。只在一批里有记录的规格，以及版本、材料等其他内容这次没有比较。',
    'No additions or removals in this batch, and no change in the quantities and specifications recorded in both batches. A specification recorded in only one batch, and other content such as versions and material grades, was not compared.')
  return notCompared.value
    ? bi('其余两批都有记录的内容未发现变化。', 'No changes were found in the rest of the content recorded in both batches.')
    : bi('按两批都有记录的内容比较，本批未发现变化。', 'No changes were found in the content recorded in both batches.')
})
let sequence = 0

function label(kind: StockPreparationBatchChangeKind): string {
  return bi(...labels[kind])
}

// A name that the server sent may also be that of an inherited property.
function known(texts: Record<string, [string, string]>, name: string): [string, string] | undefined {
  return Object.hasOwn(texts, name) ? texts[name] : undefined
}

function fieldLabel(field: string): string {
  return bi(...(known(fieldLabels, field) ?? ['其他内容', 'Other content']))
}

// What follows the bold code or name. The template drops leading spaces, so they belong to the text.
function reviewMaterial(item: StockPreparationBatchReviewItem): string {
  return [item.componentCode ? item.componentName : null, item.specification].filter(Boolean).map(text => ` ${text}`).join('')
}

function reviewReason(reason: string): string {
  return bi(...(known(reviewReasons, reason) ?? ['系统无法自动判断', 'Could not be compared for certain']))
}

type ChangeRow = StockPreparationSnapshotChanges['rows'][number]

// A total is a product of decimal quantities, so its last binary digits can be off. The server compares
// with this tolerance. Whole numbers have no such rounding.
function sameQuantity(left: number, right: number): boolean {
  return left === right || (!(Number.isInteger(left) && Number.isInteger(right))
    && Math.abs(left - right) <= 64 * Number.EPSILON * Math.max(Math.abs(left), Math.abs(right)))
}

// A number with rounding in it needs more than 15 digits. Show the shortest decimal within the tolerance.
function plain(quantity: number | null): number | null {
  if (quantity === null || Number.isInteger(quantity) || Number(quantity.toPrecision(15)) === quantity) return quantity
  for (let digits = 1; digits < 15; digits++) {
    const short = Number(quantity.toPrecision(digits))
    if (sameQuantity(short, quantity)) return short
  }
  return Number(quantity.toPrecision(15))
}

// The two amounts of a change as they are shown. When only the last digits differ, every digit is shown.
function distinct(before: number | null, after: number | null): [number | null, number | null] {
  return plain(before) === plain(after) ? [before, after] : [plain(before), plain(after)]
}

function hasDirection(row: ChangeRow): boolean {
  return row.changes.includes('increased') || row.changes.includes('decreased')
}

// The totals of a row as they are shown: one amount where the server found no change. An older server, whose
// answer has no review items, calls rounding a change as well.
function totals(row: ChangeRow): [number | null, number | null] {
  const { beforeQuantity: before, afterQuantity: after } = row
  const confirmed = hasDirection(row) && changes.value?.reviewItems !== undefined
  if (!confirmed && before !== null && after !== null && sameQuantity(before, after)) return [plain(after), plain(after)]
  return distinct(before, after)
}

function amount(quantity: number | null, unit: string | null | undefined): string {
  return `${plain(quantity) ?? '—'} ${unit ?? bi('（未记录单位）', '(no unit recorded)')}`
}

function quantities(row: ChangeRow): string {
  if (row.changes.includes('unitChanged')) return `${amount(row.beforeQuantity, row.beforeUnit)} → ${amount(row.afterQuantity, row.afterUnit)}`
  return `${compare(...totals(row))} ${row.designUnit ?? ''}`
}

function notRecorded(): string {
  return bi('未记录', 'not recorded')
}

function otherContent(row: ChangeRow): string[] {
  const shown = (field: string, value: string | number | null) => {
    if (value === null) return notRecorded()
    if (typeof value === 'number') return String(value)
    const status = field === 'lineStatus' ? known(statusLabels, value) : undefined
    return status ? bi(...status) : value
  }
  // An added or removed line exists in one batch only, so it has one value and no before and after.
  const single = row.changes.includes('added') || row.changes.includes('removed')
  const lines = (row.fields ?? []).map(({ field, before: was, after: is }) => {
    const [before, after] = typeof was !== 'string' && typeof is !== 'string' ? distinct(was, is) : [was, is]
    return fieldLabel(field) + bi('：', ': ') + (single ? shown(field, after ?? before) : `${shown(field, before)} → ${shown(field, after)}`)
  })
  if (row.changes.includes('positionChanged') && !row.fields?.some(({ field }) => field.startsWith('parent') || field === 'bomLevel')) {
    lines.push(bi('BOM 路径不同，归档里没有可显示的上级或层级差别', 'The BOM path differs. The archive shows no difference in parent or level'))
  }
  if (row.changes.includes('contentChanged')) {
    lines.push(bi('PLM 来源内容有变化，这里不能说明是哪一项，请到 PLM 核对', 'The PLM source content changed. This page cannot say which part, so check it in PLM'))
  }
  return lines
}

// Refusals carry a reason code. Anything without one is an ordinary read failure, never "no change".
function explainFailure(error: unknown): { reason: string; text: string } {
  const { status, code, details } = (error ?? {}) as IntegrationApiErrorFields
  const own = props.batch.snapshotVersion
  const version = details?.target === 'base' ? own - 1 : own
  const reason = code === 'SNAPSHOT_READS_RESULT_TOO_LARGE' ? 'too_large'
    : typeof details?.reason === 'string' ? details.reason
      : code === 'STOCK_PREPARATION_SNAPSHOT_CHANGES_UNAVAILABLE' ? 'unverified'
        : status === 404 ? 'not_found' : ''
  const admin = bi('请联系管理员检查批次归档。', 'Ask an administrator to check the batch archive.')
  const texts: Record<string, string> = {
    base_missing: bi(`找不到第 ${version} 批的归档，没有上一批可以比较。`, `The archive for batch ${version} was not found, so there is nothing to compare with. `) + admin,
    incomplete: bi(`第 ${version} 批的归档不完整或没有通过核对，不能用来比较。`, `The archive for batch ${version} is incomplete or could not be verified, so it cannot be compared. `) + admin,
    incomplete_lines: bi(`第 ${version} 批里有没读全的 BOM 行，比较结果不可靠，所以没有比较。请到 PLM 核对下级 BOM，并查看原始接收明细。`,
      `Batch ${version} has BOM lines that were not read completely, so it was not compared. Check the child BOMs in PLM and view the received lines.`),
    ambiguous: bi(`第 ${version} 批的归档记录有重复或冲突，无法确定用哪一份比较。`, `The archive records for batch ${version} are duplicated or conflicting, so it is unclear which to compare. `) + admin,
    ambiguous_lines: bi('两批里有编号重复的明细行，无法分清，所以没有比较。', 'Some lines share an identifier and cannot be told apart, so the batches were not compared. ') + admin,
    version_unclear: bi('这个项目有批次的版本号或归属无法识别，无法确定上一批。', 'A batch in this project has an unreadable version or owner, so the previous batch cannot be determined. ') + admin,
    receipt_missing: bi(`第 ${version} 批的归档读到了，但它在当前项目表没有接收登记：可能是开始登记之前接收的，也可能是在以前的项目表下接收的。所以系统不比较这两批，请到 PLM 核对。以后连续两批都有登记，就可以比较。`,
      `The archive for batch ${version} was read, but the batch has no receipt for the current project sheet. It may have been received before receipts were kept, or under an earlier project sheet. These two batches are therefore not compared here, so compare them in PLM. Comparison works again once two consecutive batches have receipts.`),
    archive_unavailable: bi('批次归档目前不可用，无法比较。', 'The batch archive is unavailable, so nothing can be compared. ') + admin,
    too_large: bi('批次数据超过一次能比较的上限，没有比较。', 'The batch data is over the limit for one comparison, so it was not compared. ') + admin,
    unverified: bi('系统无法核实上一批，所以没有比较。', 'The previous batch could not be verified, so nothing was compared. ') + admin,
    not_found: bi('找不到可核对的批次归档或接收登记。请收起批次后重新打开「按批次查看」再选；仍不行请联系管理员。',
      'No batch archive or receipt could be verified. Hide the batches, reopen View by batch and select again. If that fails, ask an administrator.'),
  }
  if (Object.hasOwn(texts, reason)) return { reason, text: texts[reason] }
  return { reason: 'read_failed', text: bi('暂时无法核对本批变更：读取没有成功，不代表没有变化。请稍后重试。',
    'Changes for this batch are unavailable. The read did not succeed, which does not mean nothing changed. Try again later.') }
}

function compare(before: string | number | null, after: string | number | null, blank = '—'): string {
  if (before === after) return String(after ?? '—')
  return `${before ?? blank} → ${after ?? blank}`
}

// The difference of the two amounts that are shown, digit by digit. A subtraction of binary numbers adds its own rounding.
function delta(row: ChangeRow): string {
  const [before, after] = totals(row)
  if (before === null || after === null || before === after) return ''
  const amounts = [before, after].map(quantity => {
    const [digits, exponent = '0'] = String(quantity).split('e')
    const [whole, fraction = ''] = digits.split('.')
    return { units: BigInt(whole + fraction), places: fraction.length - Number(exponent) }
  })
  const places = Math.max(0, ...amounts.map(own => own.places))
  const [from, to] = amounts.map(own => own.units * BigInt(10) ** BigInt(places - own.places))
  const text = String(to > from ? to - from : from - to).padStart(places + 1, '0')
  const [whole, fraction] = [text.slice(0, text.length - places), text.slice(text.length - places).replace(/0+$/, '')]
  return (to > from ? '+' : '-') + new Intl.NumberFormat(locale.value).format(BigInt(whole)) + (fraction && `.${fraction}`)
}

function close(): void {
  sequence += 1
  page.value = 0
  changes.value = null
  failure.value = null
  loading.value = false
}

onBeforeUnmount(close)

async function load(index: number | null): Promise<void> {
  if (index === null || loading.value || !props.isCurrent()) return
  const request = ++sequence
  page.value = index
  changes.value = null
  failure.value = null
  loading.value = true
  try {
    const result = await getStockPreparationSnapshotChanges(props.batch, index)
    if (request === sequence && props.isCurrent()) changes.value = result
  } catch (error) {
    if (request !== sequence || !props.isCurrent()) return
    const status = (error as IntegrationApiErrorFields | null)?.status
    if (status === 401 || status === 403) emit('access-lost')
    else failure.value = explainFailure(error)
  } finally {
    if (request === sequence) loading.value = false
  }
}

function loadMissingDetails(): Promise<void> | undefined {
  if (canLoadDetails.value) return load(page.value)
}

defineExpose({ canLoadDetails, loadMissingDetails })
</script>

<style scoped>
.batch-changes {
  display: grid;
  gap: var(--ms-space-2);
  min-width: 0;
  justify-items: start;
}
.batch-changes h3, .batch-changes p { margin: 0; font-size: 14px; }
.batch-changes__actions, .batch-changes__counts {
  display: flex;
  gap: var(--ms-space-2);
  align-items: center;
  flex-wrap: wrap;
}
.batch-changes__counts {
  list-style: none;
  margin: 0;
  padding: 0;
}
.batch-changes__counts li {
  padding: 3px 8px;
  border-radius: 5px;
  background: var(--ms-bg-page);
}
.batch-changes__review { margin: 0; padding-left: 20px; }
.batch-changes__button {
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  padding: 5px 10px;
  color: var(--ms-color-primary);
  font: inherit;
  cursor: pointer;
}
.batch-changes__button:disabled { opacity: .6; cursor: default; }
.batch-changes__scroll { max-width: 100%; overflow: auto; }
.batch-changes table { border-collapse: collapse; min-width: min(560px, 100%); }
.batch-changes :is(th, td) {
  text-align: left;
  vertical-align: top;
  padding: 8px 10px;
  border-bottom: 1px solid var(--ms-border-light);
}
.batch-changes small { display: block; color: var(--ms-text-secondary); }
</style>
