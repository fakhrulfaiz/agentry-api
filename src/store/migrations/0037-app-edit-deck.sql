-- Editable slides (kind 'deck') are saved like documents and sheets.

alter table app_edits drop constraint app_edits_kind_check;
alter table app_edits add constraint app_edits_kind_check check (kind in ('app', 'slides', 'page', 'doc', 'sheet', 'deck'));
