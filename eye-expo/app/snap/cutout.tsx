import { useState } from 'react';
import { View, Text, Image, Pressable, StyleSheet, ScrollView } from 'react-native';
import { useRouter } from 'expo-router';
import { IsolationPanel } from '../../src/components/IsolationPanel';
import { PhotoCheckPanel } from '../../src/components/PhotoCheckPanel';
import type { PhotoCheck } from '../../src/lib/intelligenceApi';
import { useSnapStore } from '../../src/lib/useSnapStore';

export default function CutoutScreen() {
  const router = useRouter();
  const heroUri = useSnapStore((s) => s.heroUri);
  const isolationMode = useSnapStore((s) => s.isolationMode);
  const clear = useSnapStore((s) => s.clear);
  const [check, setCheck] = useState<PhotoCheck | null>(null);

  if (!heroUri) {
    return (
      <View style={styles.center}>
        <Text style={styles.title}>No Photo Found</Text>
        <Pressable style={styles.primaryButton} onPress={() => router.push('/snap/camera')}>
          <Text style={styles.buttonText}>Open Camera</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} testID="cutout-screen">
      <Text style={styles.title}>Review Photo</Text>
      <Text style={styles.subtitle}>Check that the object is visible and in focus. This original photo is kept with your project.</Text>
      <Image source={{ uri: heroUri }} style={styles.image} accessibilityLabel="Original photo" testID="cutout-original" />
      <PhotoCheckPanel uri={heroUri} onResult={setCheck} />
      <IsolationPanel uri={heroUri} check={check} />

      <View style={styles.actions}>
        <Pressable style={styles.secondaryButton} onPress={() => router.push('/snap/process')} testID="cutout-continue">
          <Text style={styles.buttonText}>{isolationMode === 'confirmed' ? 'Continue with isolated object' : isolationMode === 'auto' ? 'Continue with automatic isolation' : 'Continue'}</Text>
        </Pressable>

        <Pressable style={styles.darkButton} onPress={() => router.push('/snap/camera')}>
          <Text style={styles.buttonText}>Retake</Text>
        </Pressable>

        <Pressable
          style={styles.darkButton}
          onPress={() => {
            clear();
            router.push('/');
          }}
        >
          <Text style={styles.buttonText}>Home</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  content: { padding: 16, paddingBottom: 32 },
  title: { fontSize: 28, fontWeight: '800', textAlign: 'center', marginBottom: 8, color: '#111' },
  subtitle: { textAlign: 'center', color: '#555', marginBottom: 16, fontSize: 15 },
  image: { width: '100%', height: 240, resizeMode: 'contain', marginBottom: 16, backgroundColor: '#f7f7f7', borderRadius: 8 },
  actions: { gap: 10, marginTop: 8 },
  primaryButton: { backgroundColor: '#18c6d1', paddingVertical: 15, borderRadius: 12, alignItems: 'center' },
  secondaryButton: { backgroundColor: '#5b5f97', paddingVertical: 15, borderRadius: 12, alignItems: 'center' },
  darkButton: { backgroundColor: '#444', paddingVertical: 15, borderRadius: 12, alignItems: 'center' },
  buttonText: { color: '#fff', fontWeight: '800' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, padding: 24, backgroundColor: '#fff' },
});
