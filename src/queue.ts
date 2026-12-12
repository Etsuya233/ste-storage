const IDLE = 5_000;
const INTERVAL = 30_000;

export interface Clock {
  now(): number;
  later(callback: () => void, delay: number): ReturnType<typeof setTimeout>;
  cancel(timer: ReturnType<typeof setTimeout>): void;
}

const realClock: Clock = {
  now: Date.now,
  later: (callback, delay) => setTimeout(callback, delay),
  cancel: (timer) => clearTimeout(timer),
};

interface ForcedSave {
  verify?: () => Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

function switched() {
  return new Error("聊天已切换，已取消旧保存");
}

// 同一页始终共用一条宿主调用队列。切聊只撤销未发出的任务，不能中断 ST 自己的保存。
export class SaveQueue {
  private readonly clock: Clock;
  private readonly save: () => Promise<void>;
  private readonly failed: (error: unknown) => void;
  private readonly forced: ForcedSave[] = [];
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private epoch = 0;
  private generation = false;
  private first?: number;
  private last = 0;

  constructor(
    save: () => Promise<void>,
    failed: (error: unknown) => void,
    clock: Clock = realClock,
  ) {
    this.save = save;
    this.failed = failed;
    this.clock = clock;
  }

  reset() {
    this.epoch++;
    this.cancelTimer();
    this.first = undefined;
    this.generation = false;
    for (const task of this.forced.splice(0)) task.reject(switched());
  }

  setGenerating(value: boolean) {
    if (this.generation === value) return;
    this.generation = value;
    if (this.first !== undefined) {
      // 给宿主收尾留出空闲时间。自动续写可能连续触发结束，不能重置首改时间。
      if (!value) this.last = this.clock.now();
      this.schedule();
    }
  }

  dirty() {
    this.last = this.clock.now();
    this.first ??= this.last;
    this.schedule();
  }

  flush(verify?: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      this.forced.push({ verify, resolve, reject });
      this.schedule();
    });
  }

  private cancelTimer() {
    if (this.timer !== undefined) this.clock.cancel(this.timer);
    this.timer = undefined;
  }

  // 宿主忙时只记录首末修改时间。空闲后按最新状态安排一次保存，避免积压定时任务。
  private schedule() {
    this.cancelTimer();
    if (this.running) return;
    if (this.forced.length) {
      void this.run(this.forced.shift());
      return;
    }
    if (this.first === undefined) return;
    const deadline = this.first + INTERVAL;
    const due = this.generation ? deadline : Math.min(deadline, this.last + IDLE);
    this.timer = this.clock.later(
      () => {
        this.timer = undefined;
        void this.run();
      },
      Math.max(0, due - this.clock.now()),
    );
  }

  private async run(task?: ForcedSave) {
    this.running = true;
    const epoch = this.epoch;
    try {
      // 直到真正调用宿主时才消费本批修改，后续 dirty 属于下一批。
      await Promise.resolve();
      if (this.epoch !== epoch) throw switched();
      this.first = undefined;
      await this.save();
      if (this.epoch !== epoch) throw switched();
      await task?.verify?.();
      task?.resolve();
    } catch (error) {
      if (task) task.reject(error);
      else if (this.epoch === epoch) this.failed(error);
    } finally {
      this.running = false;
      this.schedule();
    }
  }
}
