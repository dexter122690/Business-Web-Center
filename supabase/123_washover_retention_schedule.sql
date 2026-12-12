-- Applied after 122_public_washover_intake.sql.
-- First eligible new inquiry is at least six months after public launch.
begin;
create extension if not exists pg_cron;
do $$
begin
 if not exists(select 1 from cron.job where jobname='bwc-washover-six-month-retention') then
  perform cron.schedule('bwc-washover-six-month-retention','0 19 * * *','select public.expire_washover_inquiries();');
 end if;
end;
$$;
commit;
