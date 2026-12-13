import { useState, useCallback, useRef } from "react";
import { View, Text, TextInput, Pressable, ScrollView, StyleSheet, Keyboard } from "react-native";

import { Container } from "@/components/container";
import { NAV_THEME } from "@/lib/constants";
import { useColorScheme } from "@/lib/use-color-scheme";

type PlaygroundTheme = (typeof NAV_THEME)["light"];

interface ThemeProp {
  theme: PlaygroundTheme;
}

function TextInputCard({ theme }: ThemeProp) {
  const [inputValue, setInputValue] = useState("");
  return (
    <View
      testID="playground-input-card"
      style={[styles.card, { backgroundColor: theme.card, borderColor: theme.border }]}
    >
      <Text style={[styles.cardTitle, { color: theme.text }]}>Text Input</Text>
      <TextInput
        testID="playground-input"
        accessibilityLabel="Playground text input"
        style={[
          styles.textInput,
          { color: theme.text, borderColor: theme.border, backgroundColor: theme.background },
        ]}
        placeholder="Type something..."
        placeholderTextColor={theme.border}
        value={inputValue}
        onChangeText={setInputValue}
      />
      <Text testID="playground-input-mirror" style={[styles.mirrorText, { color: theme.text }]}>
        {inputValue || "(empty)"}
      </Text>
      <Pressable
        testID="playground-dismiss-keyboard"
        accessibilityLabel="Dismiss keyboard"
        accessibilityRole="button"
        onPress={() => Keyboard.dismiss()}
        style={[styles.button, { backgroundColor: theme.primary }]}
      >
        <Text style={styles.buttonText}>Dismiss Keyboard</Text>
      </Pressable>
    </View>
  );
}

function DoubleTapCard({ theme }: ThemeProp) {
  const [doubleTapStatus, setDoubleTapStatus] = useState("Ready");
  const lastTapAtRef = useRef(0);

  const handleDoubleTap = useCallback(() => {
    const now = Date.now();
    if (now - lastTapAtRef.current < 1000) {
      setDoubleTapStatus("Detected");
      lastTapAtRef.current = 0;
      return;
    }

    setDoubleTapStatus("Waiting");
    lastTapAtRef.current = now;
  }, []);

  return (
    <Pressable
      testID="playground-double-tap"
      accessibilityLabel="Double tap target"
      accessibilityRole="button"
      onPress={handleDoubleTap}
      style={[styles.card, { backgroundColor: theme.card, borderColor: theme.border }]}
    >
      <Text style={[styles.cardTitle, { color: theme.text }]}>Double Tap Target</Text>
      <Text
        testID="playground-double-tap-status"
        style={[styles.countText, { color: theme.primary }]}
      >
        {doubleTapStatus}
      </Text>
    </Pressable>
  );
}

function LongPressCard({ theme }: ThemeProp) {
  const [longPressActive, setLongPressActive] = useState(false);

  const handleLongPress = useCallback(() => {
    setLongPressActive((prev) => !prev);
  }, []);

  const foregroundColor = longPressActive ? "#ffffff" : theme.text;
  const backgroundColor = longPressActive ? theme.primary : theme.card;

  return (
    <Pressable
      testID="playground-long-press"
      accessibilityLabel="Long press target"
      accessibilityRole="button"
      onLongPress={handleLongPress}
      delayLongPress={800}
      style={[styles.card, { backgroundColor, borderColor: theme.border }]}
    >
      <Text style={[styles.cardTitle, { color: foregroundColor }]}>Long Press Target</Text>
      <Text testID="playground-long-press-status" style={{ color: foregroundColor }}>
        {longPressActive ? "Activated" : "Inactive"}
      </Text>
    </Pressable>
  );
}

function NestedClickCard({ theme }: ThemeProp) {
  const [nestedTapCount, setNestedTapCount] = useState(0);
  return (
    <Pressable
      testID="playground-nested-card"
      accessibilityLabel="Nested clickable card"
      accessibilityRole="button"
      onPress={() => setNestedTapCount((count) => count + 1)}
      style={[styles.card, { backgroundColor: theme.card, borderColor: theme.border }]}
    >
      <Text style={[styles.cardTitle, { color: theme.text }]}>Nested Click Target</Text>
      <View
        testID="playground-nested-content"
        style={[styles.nestedContent, { backgroundColor: theme.background }]}
      >
        <Text testID="playground-nested-label" style={{ color: theme.text }}>
          Tap this label to hit the parent card
        </Text>
      </View>
      <Text testID="playground-nested-status" style={[styles.mirrorText, { color: theme.primary }]}>
        {nestedTapCount === 0 ? "Idle" : `Activated ${nestedTapCount}x`}
      </Text>
    </Pressable>
  );
}

function ExpandableDetailsCard({ theme }: ThemeProp) {
  const [sectionExpanded, setSectionExpanded] = useState(false);
  return (
    <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.border }]}>
      <Pressable
        testID="playground-toggle"
        accessibilityLabel="Toggle details section"
        accessibilityRole="button"
        onPress={() => setSectionExpanded((prev) => !prev)}
      >
        <Text style={[styles.cardTitle, { color: theme.text }]}>
          {sectionExpanded ? "Hide Details" : "Show Details"}
        </Text>
      </Pressable>
      {sectionExpanded ? (
        <View testID="playground-details">
          <Text testID="playground-details-text" style={{ color: theme.text }}>
            These are the hidden details that only appear when the section is expanded.
          </Text>
        </View>
      ) : (
        <Text testID="playground-details-hidden" style={{ color: theme.text, fontSize: 12 }}>
          Tap above to reveal content
        </Text>
      )}
    </View>
  );
}

function RelativeSelectorsCard({ theme }: ThemeProp) {
  const [relativeActionCount, setRelativeActionCount] = useState(0);
  return (
    <View
      testID="playground-relative-card"
      style={[styles.card, { backgroundColor: theme.card, borderColor: theme.border }]}
    >
      <Text style={[styles.cardTitle, { color: theme.text }]}>Relative Selectors</Text>
      <View style={styles.actionRow}>
        <Text testID="playground-relative-label" style={[styles.rowLabel, { color: theme.text }]}>
          Row Action
        </Text>
        <Pressable
          testID="playground-relative-button"
          accessibilityLabel="Trigger row action"
          accessibilityRole="button"
          onPress={() => setRelativeActionCount((count) => count + 1)}
          style={[styles.inlineButton, { backgroundColor: theme.primary }]}
        >
          <Text style={styles.buttonText}>Trigger</Text>
        </Pressable>
      </View>
      <Text
        testID="playground-relative-status"
        style={[styles.mirrorText, { color: theme.primary }]}
      >
        {relativeActionCount === 0 ? "Idle" : `Triggered ${relativeActionCount}x`}
      </Text>
    </View>
  );
}

export default function Playground() {
  const { colorScheme } = useColorScheme();
  const theme = colorScheme === "dark" ? NAV_THEME.dark : NAV_THEME.light;

  return (
    <Container>
      <ScrollView testID="playground-scroll" style={styles.scrollView}>
        <View testID="playground-content" style={styles.content}>
          <Text testID="playground-title" style={[styles.title, { color: theme.text }]}>
            Interaction Playground
          </Text>
          <TextInputCard theme={theme} />
          <DoubleTapCard theme={theme} />
          <LongPressCard theme={theme} />
          <NestedClickCard theme={theme} />
          <ExpandableDetailsCard theme={theme} />
          <RelativeSelectorsCard theme={theme} />

          {/* Spacer content for scroll testing */}
          <View style={styles.spacer}>
            <Text style={[styles.spacerLabel, { color: theme.border }]}>
              Scroll down to find the sentinel
            </Text>
          </View>
          <View style={styles.spacer}>
            <Text style={[styles.spacerLabel, { color: theme.border }]}>Keep scrolling...</Text>
          </View>

          {/* Bottom sentinel */}
          <View
            testID="playground-sentinel"
            style={[styles.sentinel, { backgroundColor: theme.primary }]}
          >
            <Text testID="playground-sentinel-text" style={styles.sentinelText}>
              Bottom Reached
            </Text>
          </View>
        </View>
      </ScrollView>
    </Container>
  );
}

const styles = StyleSheet.create({
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
  },
  title: {
    fontSize: 24,
    fontWeight: "bold",
    marginBottom: 16,
  },
  card: {
    padding: 16,
    marginBottom: 16,
    borderWidth: 1,
    borderRadius: 8,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "600",
    marginBottom: 8,
  },
  textInput: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 12,
    fontSize: 16,
    marginBottom: 8,
  },
  mirrorText: {
    fontSize: 14,
    marginBottom: 12,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    marginBottom: 12,
  },
  rowLabel: {
    flex: 1,
    fontSize: 14,
  },
  inlineButton: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    minHeight: 44,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  nestedContent: {
    borderRadius: 6,
    padding: 12,
    marginBottom: 12,
  },
  button: {
    padding: 12,
    minHeight: 44,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: {
    color: "#ffffff",
    fontWeight: "600",
  },
  countText: {
    fontSize: 20,
    fontWeight: "bold",
  },
  spacer: {
    height: 300,
    justifyContent: "center",
    alignItems: "center",
  },
  spacerLabel: {
    fontSize: 14,
  },
  sentinel: {
    padding: 20,
    borderRadius: 8,
    alignItems: "center",
    marginBottom: 32,
  },
  sentinelText: {
    color: "#ffffff",
    fontSize: 18,
    fontWeight: "bold",
  },
});
