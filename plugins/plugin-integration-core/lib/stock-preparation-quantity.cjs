'use strict'

// A number as a count of its last decimal place, so that a product of them has no rounding.
function toDecimal(number) {
  const [digits, exponent = '0'] = String(number).split('e')
  const [whole, fraction = ''] = digits.split('.')
  return { units: BigInt(whole + fraction), places: fraction.length - Number(exponent) }
}

function multiplyDecimals(left, right) {
  return { units: left.units * right.units, places: left.places + right.places }
}

function decimalText({ units, places }) {
  return `${units}e${-places}`
}

// Plain decimal text for non-negative stock and demand, including sub-unit amounts.
function formatDecimal(units, places) {
  if (places === 0) return String(units)
  const digits = String(units).padStart(places + 1, '0')
  const point = digits.length - places
  let end = digits.length
  while (end > point && digits[end - 1] === '0') end--
  const whole = digits.slice(0, point)
  return end === point ? whole : whole + '.' + digits.slice(point, end)
}

// The sheet and the snapshot store numbers. A long fraction takes the nearest number, as it always did:
// refusing it would drop ordinary parts, since three levels of six decimals already exceed 17 digits.
// Past the safe integers whole units would be lost, and an amount too small to store would become zero.
// Those return null, and the caller holds the row.
function storableQuantity(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER) return null
  if (number === 0 && /^[^e]*[1-9]/i.test(String(value))) return null
  return number
}

function quantityProduct(parent, own) {
  return storableQuantity(decimalText(multiplyDecimals(toDecimal(parent), toDecimal(own))))
}

// Whether two amounts differ by no more than the binary rounding of a product over 30 BOM levels.
const isRounding = (left, right) => Math.abs(left - right) <= 64 * Number.EPSILON * Math.max(Math.abs(left), Math.abs(right))

// Being close is not proof. Replay the original factors both ways, including
// sheets that rounded the decimal product at each intermediate assembly.
function isRoundedTotal(before, after, factors) {
  if (!Number.isFinite(before) || !Number.isFinite(after) || before === after || !isRounding(before, after)
    || !factors || factors.length < 2) return false
  let binary = 1
  let rounded = 1
  let product = toDecimal(1)
  for (const factor of factors) {
    if (!Number.isFinite(factor)) return false
    binary *= factor
    if (rounded !== null) rounded = quantityProduct(rounded, factor)
    product = multiplyDecimals(product, toDecimal(factor))
  }
  return (before === binary || before === rounded) && after === storableQuantity(decimalText(product))
}

module.exports = { toDecimal, multiplyDecimals, decimalText, formatDecimal, storableQuantity, quantityProduct, isRounding, isRoundedTotal }
