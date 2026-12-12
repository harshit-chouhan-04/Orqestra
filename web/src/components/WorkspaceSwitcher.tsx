import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Plus, RotateCw, Users } from "lucide-react";
import { TEAM_NAME_MAX_LENGTH } from "@paperclipai/shared";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";
import { Label } from "@paperclipai/ui-kit/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@paperclipai/ui-kit/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@paperclipai/ui-kit/dropdown-menu";
import { ApiError } from "../api/client";
import { workspaceApi } from "../api/workspace";
import { useWorkspace } from "../context/WorkspaceContext";
import { queryKeys } from "../lib/queryKeys";

function errorText(error: unknown): string {
  if (error instanceof ApiError && error.code === "team_limit") return error.message;
  if (error instanceof ApiError && error.code === "teams_disabled") return "Teams aren't turned on for this Orqestra.";
  return "The team wasn't created. Check your connection and try again.";
}

/** Names a new team, creates it, and opens it. */
export function CreateTeamDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { user, switchTo } = useWorkspace();
  const queryClient = useQueryClient();
  const nameId = useId();
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: () => workspaceApi.createTeam(name.trim()),
    onSuccess: async (team) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces(user.id) });
      setName("");
      onOpenChange(false);
      switchTo(team.issuePrefix);
    },
  });
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!create.isPending) onOpenChange(next); }}>
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) create.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Create a team</DialogTitle>
            <DialogDescription>
              A team is a shared workspace. You can invite people to it, and its requests are visible to everyone in it.
              A team starts with no credits and has its own balance. Ask your administrator to add credits to it.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={nameId}>Team name</Label>
            <Input id={nameId} value={name} maxLength={TEAM_NAME_MAX_LENGTH} autoFocus
              onChange={(event) => setName(event.target.value)} placeholder="For example, Bakery team" />
          </div>
          {create.isError ? <p role="alert" className="text-sm text-orq-danger">{errorText(create.error)}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={create.isPending}>Cancel</Button>
            <Button type="submit" disabled={!name.trim() || create.isPending}>{create.isPending ? "Creating…" : "Create team"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The top bar's workspace menu: the personal workspace, each team, and
 * Create a team when the person may make one. Hidden when there is nothing to
 * switch to and nothing to create, so people who work alone never see it.
 */
export function WorkspaceSwitcher() {
  const workspace = useWorkspace();
  const [creating, setCreating] = useState(false);
  const hasChoice = workspace.workspaces.length > 1 || workspace.list.canCreateTeam || Boolean(workspace.list.error);
  if (!hasChoice) return null;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" className="min-h-11 min-w-0 max-w-36 sm:max-w-56" aria-label={`Workspace: ${workspace.name}. Switch workspace`}>
            {workspace.kind === "team" ? <Users aria-hidden="true" /> : null}
            <span className="truncate">{workspace.kind === "personal" ? "Personal" : workspace.name}</span>
            <ChevronDown aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          {workspace.workspaces.map((item) => (
            <DropdownMenuItem key={item.companyId} onSelect={() => { if (item.companyId !== workspace.companyId) workspace.switchTo(item.issuePrefix); }}>
              <Check aria-hidden="true" className={item.companyId === workspace.companyId ? "" : "invisible"} />
              <span className="truncate">{item.kind === "personal" ? "Personal" : item.name}</span>
            </DropdownMenuItem>
          ))}
          {workspace.list.error ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => workspace.list.retry()}>
                <RotateCw aria-hidden="true" />Your teams didn't load. Try again
              </DropdownMenuItem>
            </>
          ) : null}
          {workspace.list.canCreateTeam ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setCreating(true)}>
                <Plus aria-hidden="true" />Create a team
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateTeamDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}
