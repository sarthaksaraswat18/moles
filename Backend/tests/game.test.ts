import assert from 'node:assert/strict'
import test from 'node:test'

import { getGameLogicSettings, getRoundChanceTable, getRoundHitChance } from '../src/game.ts'

test('non-production mode uses the base table regardless of bet size', () => {
  const moleCount = 6
  const expectedChance = getRoundChanceTable()[moleCount][0] * 0.7
  const originalNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'test'

  try {
    assert.equal(getGameLogicSettings().mode, 'current')

    for (const betAmount of [20, 100, 5000, 10000]) {
      assert.equal(getRoundHitChance(moleCount, 1, betAmount), expectedChance)
    }
  } finally {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV
    } else {
      process.env.NODE_ENV = originalNodeEnv
    }
  }
})

test('production mode uses configured bet-tier hit chances without rescaling', () => {
  const originalNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'

  try {
    assert.equal(getRoundHitChance(6, 1, 20), 0.98)
    assert.equal(getRoundHitChance(6, 2, 20), 0.92)
    assert.equal(getRoundHitChance(6, 1, 100), 0.92)
    assert.equal(getRoundHitChance(6, 1, 5000), 0)
    assert.equal(getRoundHitChance(6, 1, 10000), 0)
  } finally {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV
    } else {
      process.env.NODE_ENV = originalNodeEnv
    }
  }
})
