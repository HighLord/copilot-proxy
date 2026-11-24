'use strict';

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.status = 400;
  }
}

function checkString(value, max, field, { allowEmpty = true } = {}) {
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`);

  if (!allowEmpty && value.trim() === '') throw new ValidationError(`${field} must not be empty`);
  return value;
}

function checkStringList(value, field) {
  if (!Array.isArray(value)) throw new ValidationError(`${field} must be a list of strings`);
  return value.map((item) => checkString(item, undefined, field).trim()).filter(Boolean);
}

function checkPlainObject(value, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(`${field} must be a JSON object`);
  }
  return JSON.parse(JSON.stringify(value));
}

module.exports = { ValidationError, checkString, checkStringList, checkPlainObject };
