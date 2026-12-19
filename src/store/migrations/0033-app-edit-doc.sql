-- A doc is an app of kind 'doc'; the person can also make an app by hand (a row with no show_app line in the chat's log).

alter table app_edits drop constraint app_edits_kind_check;
alter table app_edits add constraint app_edits_kind_check check (kind in ('app', 'slides', 'page', 'doc'));
