'use strict';
/* queue.js — 串行队列 + 随机间隔（拟人节奏：一次只有一个请求在飞） */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function rand(min, max) {
  return min + Math.random() * (max - min);
}

class SerialQueue {
  /**
   * @param {{minDelayMs?:number, maxDelayMs?:number}} opts
   */
  constructor(opts = {}) {
    this.minDelayMs = opts.minDelayMs != null ? opts.minDelayMs : 2000;
    this.maxDelayMs = opts.maxDelayMs != null ? opts.maxDelayMs : 6000;
    this.chain = Promise.resolve();
    this.length = 0;
  }

  get pending() {
    return this.length;
  }

  enqueue(job) {
    this.length++;
    const run = this.chain.then(async () => {
      if (this.minDelayMs > 0 || this.maxDelayMs > 0) {
        await sleep(rand(this.minDelayMs, Math.max(this.minDelayMs, this.maxDelayMs)));
      }
      return job();
    });
    // 队列链永不因单个任务失败而断掉
    this.chain = run.then(
      () => {},
      () => {}
    );
    return run.finally(() => {
      this.length--;
    });
  }
}

module.exports = { SerialQueue, sleep, rand };