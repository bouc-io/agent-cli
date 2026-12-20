import React, { useEffect, useState, useRef } from "react";
import { Box, Text, useInput } from "ink";

interface Props {
  url: string;
  maxChars?: number;
  timeoutSeconds?: number;
  onApprove: () => void;
  onReject: (reason: string) => void;
}

/** Host of a URL, or "" when it does not parse (the tool then rejects it anyway). */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

export function WebFetchApprovalView({
  url,
  maxChars,
  timeoutSeconds = 60,
  onApprove,
  onReject,
}: Props) {
  const [remaining, setRemaining] = useState(timeoutSeconds);
  const decided = useRef(false);
  const host = hostOf(url);

  useEffect(() => {
    const interval = setInterval(() => {
      setRemaining((r) => {
        const next = r - 1;
        if (next <= 0 && !decided.current) {
          decided.current = true;
          clearInterval(interval);
          onReject("Approval timed out — URL not fetched");
        }
        return next;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [onReject]);

  useInput((input, key) => {
    if (decided.current) return;
    if (input === "y" || input === "Y") {
      decided.current = true;
      onApprove();
    } else if (input === "n" || input === "N" || key.escape) {
      decided.current = true;
      onReject("User rejected web fetch");
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={2}
      paddingY={1}
      marginY={1}
    >
      <Text color="yellow" bold>
        Agent wants to fetch a URL
      </Text>

      {host && (
        <Box marginTop={1}>
          <Text dimColor>host: </Text>
          <Text color="yellow" bold>
            {host}
          </Text>
        </Box>
      )}

      {/* The whole URL: its path and query are what would leave this machine. */}
      <Box>
        <Text dimColor>url: </Text>
        <Text>{url}</Text>
      </Box>

      {maxChars !== undefined && (
        <Box>
          <Text dimColor>max chars: {maxChars}</Text>
        </Box>
      )}

      <Box marginTop={1}>
        <Text>Fetch this? </Text>
        <Text color="green" bold>
          [y]
        </Text>
        <Text>es / </Text>
        <Text color="red" bold>
          [N]
        </Text>
        <Text>o</Text>
        <Text dimColor>
          {"  "}(auto-reject in {remaining}s)
        </Text>
      </Box>
    </Box>
  );
}
