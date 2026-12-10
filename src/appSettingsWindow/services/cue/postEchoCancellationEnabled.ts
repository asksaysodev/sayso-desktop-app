import apiClient from "@/config/axios";
import { PostEchoCancellationEnabledResponse } from "../../types";

export default async function postEchoCancellationEnabled(echoCancellationEnabled: boolean): Promise<PostEchoCancellationEnabledResponse> {
    const response = await apiClient.post(`sales-coach/settings/echo-cancellation-enabled`, { echoCancellationEnabled });

    if (!response?.data) {
        throw new Error('Failed to update echo cancellation setting');
    }

    return response.data;
}
