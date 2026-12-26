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

module.exports = { toDecimal, multiplyDecimals, decimalText, storableQuantity, quantityProduct }
