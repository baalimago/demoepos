-- Moderation of users: why and by whom an account was banned, and the permissions for it.
alter table users
  add column status_reason text check (char_length(status_reason) <= 300),
  add column status_changed_at timestamptz,
  add column status_changed_by uuid references users(id) on delete set null;

insert into permissions (id, description) values
  ('user.ban',    'Ban and unban users, end their sessions, remove what they wrote'),
  ('user.delete', 'Delete an account for good');

-- Moderators see who is who and can ban; only an owner deletes.
insert into role_permissions (role_id, permission_id) values
  ('moderator', 'iam.view'), ('moderator', 'user.ban'),
  ('admin', 'user.ban'),
  ('owner', 'user.ban'), ('owner', 'user.delete');
