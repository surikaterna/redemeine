/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  modulePathIgnorePatterns: ['<rootDir>/.cache/'],
  moduleNameMapper: {
    '^@redemeine/projection/seed-contract$': '<rootDir>/packages/projection/src/seed-contract.ts',
    '^@redemeine/(.+)$': '<rootDir>/packages/$1/src'
  }
};
