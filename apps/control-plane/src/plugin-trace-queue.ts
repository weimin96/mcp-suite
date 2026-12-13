// One delivery at a time and a bounded backlog per sink. Never await I/O
// in a gateway response/close handler or confuse enqueue with durability.
export class TraceQueue<T> {
  private readonly waiting:T[]=[];
  private active=0;
  private running?:Promise<void>;
  private dropped=0;
  private failedBatches=0;
  private delivered=0;
  private degraded=false;
  private closing=false;
  constructor(private readonly send:(batch:T[])=>Promise<number>) {}

  push(row:T) {
    if(this.closing||this.waiting.length+this.active>=64){this.dropped++;return;}
    this.waiting.push(row);
    this.running??=Promise.resolve().then(()=>this.drain());
  }

  private async drain() {
    while(this.waiting.length){
      const batch=this.waiting.splice(0,16);
      this.active=batch.length;
      let count=0;
      try{count=await this.send(batch);}
      catch{/* A failed sink is observable but must never fail the business request. */}
      this.degraded=count!==batch.length;
      if(this.degraded)this.failedBatches++;
      this.dropped+=batch.length-count;
      this.delivered+=count;
      this.active=0;
    }
    this.running=undefined;
  }

  status(){
    return {pending:this.waiting.length+this.active,delivered:this.delivered,dropped:this.dropped,
      failedBatches:this.failedBatches,degraded:this.degraded};
  }

  async close(){
    this.closing=true;
    // Each send is itself bounded. A stalled collector must not hold shutdown
    // for the sum of all queued batches.
    if(!this.running)return;
    let timer:NodeJS.Timeout|undefined;
    await Promise.race([this.running,new Promise<void>(resolve=>{
      timer=setTimeout(()=>{this.dropped+=this.waiting.length;this.waiting.length=0;resolve();},1500);
    })]);
    clearTimeout(timer);
  }
}
