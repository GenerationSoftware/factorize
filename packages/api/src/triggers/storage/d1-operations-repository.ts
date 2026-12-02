type Delivery = {
  id:string;provider:string;deliveryId:string;event:string;action:string;outcome:string;detail:string;receivedAt:number;
};
const fields = 'id,provider,delivery_id AS deliveryId,event_type AS event,event_action AS action,outcome,detail,received_at AS receivedAt';
const iso = (value:number) => new Date(value).toISOString();
const present = (row:Delivery) => ({...row,receivedAt:iso(row.receivedAt)});

export class D1OperationsRepository {
  constructor(private db:D1Database,private tenant:string) {}

  async triggerEvents(id:string,limit:number) {
    const {results} = await this.db.prepare(`SELECT e.id,d.provider,d.delivery_id AS deliveryId,e.outcome,e.detail,e.created_at AS receivedAt
      FROM webhook_delivery_events e JOIN webhook_deliveries d ON (d.tenant_id,d.id)=(e.tenant_id,e.delivery_id)
      WHERE e.tenant_id=?1 AND e.trigger_id=?2 ORDER BY e.created_at DESC,e.id DESC LIMIT ?3`).bind(this.tenant,id,limit)
      .all<Pick<Delivery,"id"|"provider"|"deliveryId"|"outcome"|"detail"|"receivedAt">>();
    return results.map(row=>({...row,receivedAt:iso(row.receivedAt)}));
  }

  async delivery(id:string) {
    const first = await this.db.prepare(`SELECT ${fields} FROM webhook_deliveries WHERE tenant_id=?1 AND (id=?2 OR delivery_id=?2)
      ORDER BY received_at DESC,id DESC LIMIT 1`).bind(this.tenant,id).first<Delivery>();
    if (!first) return null;
    const {results} = await this.db.prepare(`SELECT trigger_id AS triggerId,outcome,detail,created_at AS createdAt
      FROM webhook_delivery_events WHERE tenant_id=?1 AND delivery_id=?2 ORDER BY created_at,id`)
      .bind(this.tenant,first.id).all<{triggerId:string;outcome:string;detail:string;createdAt:number}>();
    return {...present(first),timeline:results.map(row=>({...row,createdAt:iso(row.createdAt)}))};
  }

  async deliveries(query: URLSearchParams) {
    const rawLimit = Number(query.get("limit") ?? 50), limit = Number.isSafeInteger(rawLimit) ? Math.max(1,Math.min(100,rawLimit)) : 50;
    const values: (string|number)[] = [this.tenant], where = ["d.tenant_id=?1"];
    const filters = {provider:"provider",deliveryId:"delivery_id",event:"event_type",action:"event_action",outcome:"outcome"};
    for (const [key,column] of Object.entries(filters)) {
      const value = query.get(key);
      if (value) where.push("d."+column+"=?"+values.push(value));
    }
    const trigger = query.get("triggerId");
    if (trigger) where.push(`EXISTS(SELECT 1 FROM webhook_delivery_events e
      WHERE (e.tenant_id,e.delivery_id,e.trigger_id)=(d.tenant_id,d.id,?${values.push(trigger)}))`);
    const search = query.get("q");
    if (search) {
      const index = values.push("%"+search+"%");
      where.push(`(d.delivery_id LIKE ?${index} OR d.detail LIKE ?${index})`);
    }
    const cursor = query.get("cursor");
    if (cursor) {
      try {
        const value = JSON.parse(atob(cursor.replaceAll("-","+").replaceAll("_","/")));
        const time = Date.parse(value.at);
        if (Number.isFinite(time) && typeof value.id==="string") {
          where.push(`(d.received_at,d.id)<(?${values.push(time)},?${values.push(value.id)})`);
        }
      } catch { /* An invalid cursor starts at the first page. */ }
    }
    for (const [key,sign] of [["from",">="],["to","<="]] as const) {
      const value = query.get(key);
      const milliseconds = value === null ? NaN : Date.parse(value);
      if (Number.isFinite(milliseconds)) where.push("d.received_at"+sign+"?"+values.push(milliseconds));
    }
    const {results} = await this.db.prepare(`SELECT ${fields} FROM webhook_deliveries d WHERE ${where.join(" AND ")}
      ORDER BY received_at DESC,id DESC LIMIT ?${values.push(limit+1)}`).bind(...values).all<Delivery>();
    const items = results.slice(0,limit).map(present), last = items.at(-1);
    return {items,nextCursor:results.length>limit && last ?
      btoa(JSON.stringify({at:last.receivedAt,id:last.id})).replaceAll("+","-").replaceAll("/","_").replaceAll("=","") : null};
  }
}
