import { create } from "zustand";

export const useBridgeProject = create<{ projectId: string | null; select: (id: string | null) => void }>(set => ({
    projectId: null,
    select: projectId => set({ projectId }),
}));
