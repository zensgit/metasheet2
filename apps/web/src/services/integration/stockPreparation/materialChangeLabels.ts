import type { DispositionChangeType, DispositionLevel } from './materialDisposition'

export const dispositionLevelLabels: Readonly<Record<DispositionLevel, readonly [string, string]>> = {
  must: ['必须确认', 'Must confirm'], warn: ['提示变化', 'Flag change'],
  auto: ['自动处理', 'Handle automatically'], log: ['仅记录', 'Log only'],
}

// Shared with the snapshot comparison so the same change has the same name in the rule editor.
export const materialChangeLabels: Readonly<Record<DispositionChangeType, readonly [string, string]>> = {
  added: ['新增物料', 'Material added'], removed: ['移除物料', 'Material removed'],
  quantity_changed: ['数量变更', 'Quantity changed'], unit_changed: ['单位变更', 'Unit changed'],
  version_changed: ['版本变更', 'Version changed'], path_changed: ['BOM 位置变更', 'BOM position changed'],
  parent_changed: ['上级物料变更', 'Parent material changed'], material_changed: ['材质变更', 'Material substituted'],
  component_code_changed: ['零件号变更', 'Component code changed'],
  source_fingerprint_changed: ['来源内容变更', 'Source content changed'],
  invalid_qty: ['数量无效', 'Invalid quantity'], missing_child_bom: ['缺少下层 BOM', 'Missing child BOM'],
  duplicate_path_key: ['BOM 路径重复', 'Duplicate BOM path'], missing_path_key: ['缺少 BOM 路径', 'Missing BOM path'],
  spec_changed: ['规格变更', 'Specification changed'], name_changed: ['名称变更', 'Name changed'],
  material_type_changed: ['材料类型变更', 'Material type changed'], blank_type_changed: ['毛坯类型变更', 'Blank type changed'],
}
