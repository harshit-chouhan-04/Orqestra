import { useState, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { BarChart, LineChart, Sparkline } from "@/components/Charts";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { DateRangePicker, dateRangeForPreset, type DateRangeValue } from "@/components/DateRangePicker";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/api/client";

interface ExampleRow {
  id: string;
  name: string;
  owner: string;
  credits: number;
  status: "active" | "paused";
}

const ROWS: ExampleRow[] = [
  { id: "ws_01", name: "Bakery team", owner: "grace@example.com", credits: 1250, status: "active" },
  { id: "ws_02", name: "Ada's workspace", owner: "ada@example.com", credits: 97.5, status: "active" },
  { id: "ws_03", name: "Atelier", owner: "lin@example.com", credits: 0, status: "paused" },
];

const COLUMNS: readonly DataTableColumn<ExampleRow>[] = [
  { id: "name", header: "Workspace", cell: (row) => row.name, sortValue: (row) => row.name, searchValue: (row) => row.name },
  { id: "owner", header: "Owner", cell: (row) => row.owner, searchValue: (row) => row.owner },
  { id: "id", header: "ID", cell: (row) => row.id, mono: true, defaultHidden: true },
  { id: "credits", header: "Credits", cell: (row) => row.credits.toLocaleString(), sortValue: (row) => row.credits, align: "end", mono: true },
  { id: "status", header: "Status", cell: (row) => <StatusBadge status={row.status} /> },
];

const NOW = new Date(2026, 11, 13, 12, 0);

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="paperclip-story__frame flex flex-col gap-4 p-5">
      <div className="paperclip-story__label">{title}</div>
      {children}
    </section>
  );
}

function AdminDataPrimitives() {
  const [range, setRange] = useState<DateRangeValue>(() => dateRangeForPreset("30d", NOW));
  return (
    <div className="flex flex-col gap-6 p-6">
      <Section title="ResourceHeader">
        <ResourceHeader
          title="Bakery team"
          resourceId="ws_01"
          status={{ status: "active" }}
          description="A team workspace with three members."
          actions={<Button variant="outline" size="sm">Adjust credits</Button>}
        />
      </Section>
      <Section title="DataTable: rows, search, sort, columns, row actions, Load more">
        <DataTable
          label="Example workspaces"
          columns={COLUMNS}
          rows={ROWS}
          rowKey={(row) => row.id}
          rowLabel={(row) => row.name}
          rowHref={(row) => `/admin/workspaces/${row.id}`}
          searchPlaceholder="Search workspaces"
          rowActions={() => [{ label: "Adjust credits", onSelect: () => undefined }]}
          pagination={{ hasMore: true, isLoadingMore: false, onLoadMore: () => undefined }}
          empty={{ message: "No workspaces yet." }}
        />
      </Section>
      <Section title="DataTable: compact and loading">
        <DataTable label="Loading example" columns={COLUMNS} rows={undefined} isLoading density="compact"
          rowKey={(row) => row.id} empty={{ message: "No workspaces yet." }} />
      </Section>
      <Section title="DataTable: empty says what to do first">
        <DataTable label="Empty example" columns={COLUMNS} rows={[]} rowKey={(row) => row.id}
          empty={{ message: "No admins hold a role yet. Add the first one.", action: "Add admin", onAction: () => undefined }} />
      </Section>
      <Section title="DataTable: error with retry">
        <DataTable label="Error example" columns={COLUMNS} rows={undefined} rowKey={(row) => row.id}
          error={new ApiError("Forbidden", 403, { error: "Your role can't read workspaces." })}
          errorAction="load the workspaces" onRetry={() => undefined} empty={{ message: "No workspaces yet." }} />
      </Section>
      <Section title="DateRangePicker">
        <DateRangePicker value={range} onChange={setRange} now={() => NOW} />
        <p className="font-mono text-xs text-muted-foreground">from={range.from ?? "—"} to={range.to ?? "—"}</p>
      </Section>
      <Section title="Charts (illustrative values for the story only)">
        <LineChart
          title="Requests per day"
          description="Requests started and finished over a week"
          series={[
            { name: "Started", points: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((label, index) => ({ label, value: [4, 7, 5, 9, 12, 6, 3][index]! })) },
            { name: "Finished", points: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((label, index) => ({ label, value: [3, 6, 5, 8, 10, 6, 2][index]! })) },
          ]}
        />
        <BarChart title="Orders per month" data={[{ label: "Oct", value: 18 }, { label: "Nov", value: 26 }, { label: "Dec", value: 31 }]} tone={2} />
        <div className="flex items-center gap-2 text-sm">
          Credits used <Sparkline label="Credits used per day" values={[4, 9, 2, 6, 8, 5, 11]} />
        </div>
      </Section>
    </div>
  );
}

const meta = {
  id: "foundations-admin-data-primitives",
  title: "Foundations/Admin data primitives",
  component: AdminDataPrimitives,
  parameters: {
    docs: {
      description: {
        component:
          "Shared admin console building blocks: DataTable states, DateRangePicker presets, SVG chart primitives on the chart tokens and ResourceHeader.",
      },
    },
    paperclip: {
      "capabilities": [
        "developer-labs/design"
      ],
      "implementation": "production",
      "boundary": "fixtures",
      "notes": "Renders the shipped components with fixture rows and illustrative chart values; no admin API is called.",
      "home": "foundations",
      "exception": "Shared foundations or contributor guide; no single business capability owns this suite."
    },
  },
} satisfies Meta<typeof AdminDataPrimitives>;

export default meta;

type Story = StoryObj<typeof meta>;

export const AllStates: Story = {};
