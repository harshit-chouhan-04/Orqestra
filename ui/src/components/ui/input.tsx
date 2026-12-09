import * as React from "react"
import { Input as KitInput } from "@paperclipai/ui-kit/input"

import { cn } from "@/lib/utils"
import { ANALYTICS_NO_CAPTURE_CLASS } from "@/lib/analytics/privacy"

// The kit input knows nothing about product analytics; the admin app adds its marker here.
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <KitInput
      type={type}
      // Password fields hold secrets: never recorded by product analytics.
      className={cn(type === "password" && ANALYTICS_NO_CAPTURE_CLASS, className)}
      {...props}
    />
  )
}

export { Input }
