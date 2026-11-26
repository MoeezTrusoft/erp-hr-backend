-- SDLC P1-D3: availability events for PM / SDLC scheduling (hr.availability.changed.v1, contracts
-- events/pm-execution.js 0.15.1). Replaces hr_publish_pm_availability from 20261102180000_pm_availability.
-- Triggers, the version counter and the outbox route (jobs/outbox.dispatcher.js -> pm:source-events) are unchanged.
--
-- Changes:
-- 1. Window: exceptions that ended before CURRENT_DATE - 90 are not sent (scheduling looks forward); the payload
--    says so with exceptionsFrom. Before, an employee's whole history was sent on every change.
-- 2. Cap: at most 20000 exceptions (the contract maximum), earliest first; exceptionsTruncated tells PM the list
--    was cut. Before, an employee over the cap was sent as available=false with no exceptions, so scheduling
--    dropped a working person silently and labelled them inactive.
-- 3. Per-day leave decisions (HR-LEAVE-PARTIAL-01, leave_request_days): a request with day rows contributes only
--    its APPROVED days, grouped into consecutive ranges; a rejected day inside an approved request no longer
--    blocks the schedule. Requests without day rows keep their start..end range. Day decisions are written
--    before the request turns APPROVED and are frozen afterwards, so the existing leave_requests trigger sees the
--    final days.
-- `available` is again only the employment state (active employee and active status).
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE OR REPLACE FUNCTION hr_publish_pm_availability(tid UUID,eid INTEGER) RETURNS void LANGUAGE plpgsql AS $$
DECLARE rev BIGINT; event_id TEXT:=gen_random_uuid()::TEXT; exceptions JSONB; account_id INTEGER; available BOOLEAN;
        window_from DATE:=CURRENT_DATE-90; total INTEGER; cap CONSTANT INTEGER:=20000;
BEGIN
 IF tid IS NULL THEN RETURN; END IF;
 INSERT INTO hr_pm_availability_versions("tenantId","employeeId") VALUES(tid,eid)
 ON CONFLICT("tenantId","employeeId") DO UPDATE SET version=hr_pm_availability_versions.version+1 RETURNING version INTO rev;
 SELECT "userId",COALESCE(lower(trim(employement_status))='active' AND lower(trim(status))='active',false) INTO account_id,available FROM "Employee" WHERE id=eid AND tenant_id=tid;
 IF NOT FOUND THEN available:=false; END IF;
 WITH day_rows AS (
   -- approved days of approved requests that have day rows, as consecutive ranges
   SELECT r.id rid,d.date::date dt,d.date::date-(row_number() OVER (PARTITION BY r.id ORDER BY d.date))::int grp,
          r."totalDays"=floor(r."totalDays") precise
   FROM leave_requests r JOIN leave_request_days d ON d."leaveRequestId"=r.id
   WHERE r."tenantId"=tid AND r."employeeId"=eid AND r.status='APPROVED' AND d.decision='APPROVED'
 ), inputs AS (
   SELECT 'request:'||rid||':'||min(dt)::text source,'LEAVE' kind,min(dt) s,max(dt) e,bool_and(precise) precise
   FROM day_rows GROUP BY rid,grp
   UNION ALL
   SELECT 'request:'||id,'LEAVE',"startDate"::date,"endDate"::date,"totalDays"=floor("totalDays")
   FROM leave_requests r WHERE "tenantId"=tid AND "employeeId"=eid AND status='APPROVED'
     AND NOT EXISTS (SELECT 1 FROM leave_request_days d WHERE d."leaveRequestId"=r.id)
   UNION ALL
   SELECT 'leave:'||id,'LEAVE',start_date::date,end_date::date,true
   FROM "Leave" WHERE "tenantId"=tid AND "employeeId"=eid AND status='APPROVED'
   UNION ALL
   SELECT 'holiday:'||h.id,'HOLIDAY',h.date::date,h.date::date,h."fullDay"
   FROM holidays h JOIN employee_holiday_calendars c ON c."holidayCalendarId"=h."holidayCalendarId" AND c."tenantId"=h."tenantId"
   WHERE h."tenantId"=tid AND c."employeeId"=eid AND h.date>=c."effectiveFrom"::date AND (c."effectiveTo" IS NULL OR h.date<=c."effectiveTo")
 ), windowed AS (
   SELECT source,kind,s,e,precise,row_number() OVER (ORDER BY s,source) rn,count(*) OVER () n
   FROM inputs WHERE e>=window_from AND e>=s
 )
 SELECT COALESCE(max(n),0)::int,
        COALESCE(jsonb_agg(jsonb_build_object('source',source,'kind',kind,'startDate',s::text,'endDate',e::text,'precise',precise) ORDER BY rn) FILTER (WHERE rn<=cap),'[]'::jsonb)
   INTO total,exceptions FROM windowed;
 INSERT INTO outbox_events(id,"tenantId","eventName","aggregateType","aggregateId",payload)
 VALUES(event_id,tid,'hr.availability.changed.v1','Employee',eid::text,jsonb_build_object('id',event_id,'name','hr.availability.changed.v1','tenantId',tid::text,'version',1,'occurredAt',CURRENT_TIMESTAMP,'actor',jsonb_build_object('type','service','id','erp-hr-backend'),'correlationId',event_id,
 'payload',jsonb_build_object('employeeId',eid,'userId',account_id,'available',available,'sourceVersion',rev::text,'exceptions',exceptions,
                              'exceptionsFrom',window_from::text,'exceptionsTruncated',total>cap)));
END $$;
COMMIT;
