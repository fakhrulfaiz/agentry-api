-- A sheet is an app of kind 'sheet': its html is a JSON workbook.

alter table app_edits drop constraint app_edits_kind_check;
alter table app_edits add constraint app_edits_kind_check check (kind in ('app', 'slides', 'page', 'doc', 'sheet'));
